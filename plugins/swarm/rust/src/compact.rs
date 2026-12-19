use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use flate2::read::GzDecoder;

use crate::fsx;
use crate::log_line_filter::filter_log_line;

pub const RENAME_ATTEMPTS: u32 = 3;
pub const RENAME_BACKOFF_MS: u64 = 50;

#[derive(Debug, Clone)]
pub enum CompactOutcome {
    Compacted {
        before: u64,
        after: u64,
        changed: bool,
    },
    Skipped {
        reason: String,
        failed: bool,
    },
}

pub fn format_bytes(n: u64) -> String {
    if n >= 1024 * 1024 {
        format!("{:.1} MB", (n as f64) / (1024.0 * 1024.0))
    } else if n >= 1024 {
        format!("{:.1} KB", (n as f64) / 1024.0)
    } else {
        format!("{n} B")
    }
}

/// Walk `root` recursively and return every `<run>/results/*.log` or `*.log.gz`
/// transcript file, excluding `*.ask.log`, sorted lexicographically.
pub fn transcript_files(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    walk_transcripts(root, &mut found);
    found.sort();
    found
}

fn walk_transcripts(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let in_results = dir.file_name().and_then(|s| s.to_str()) == Some("results");
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            walk_transcripts(&path, out);
            continue;
        }
        if !ft.is_file() || !in_results {
            continue;
        }
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.ends_with(".ask.log") {
            continue;
        }
        if name_str.ends_with(".log") || name_str.ends_with(".log.gz") {
            out.push(path);
        }
    }
}

fn is_retryable_rename(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
        if matches!(err.raw_os_error(), Some(5 | 32 | 33)) {
            return true;
        }
    }
    #[cfg(unix)]
    {
        if matches!(
            err.raw_os_error(),
            Some(libc::EPERM | libc::EBUSY | libc::EACCES)
        ) {
            return true;
        }
    }
    false
}

/// Rename with bounded retry for Windows concurrent-reader EPERM/EBUSY/EACCES races.
pub fn rename_with_retry(from: &Path, to: &Path) -> bool {
    for attempt in 1..=RENAME_ATTEMPTS {
        match fs::rename(from, to) {
            Ok(()) => return true,
            Err(e) => {
                if !is_retryable_rename(&e) {
                    return false;
                }
                if attempt < RENAME_ATTEMPTS {
                    thread::sleep(Duration::from_millis(RENAME_BACKOFF_MS * u64::from(attempt)));
                }
            }
        }
    }
    false
}

fn remove_quietly(path: &Path) {
    let _ = fs::remove_file(path);
}

fn strip_gz_suffix(path: &Path) -> Option<PathBuf> {
    let s = path.to_str()?;
    let stripped = s.strip_suffix(".gz")?;
    Some(PathBuf::from(stripped))
}

fn stream_filter<R: BufRead, W: Write>(
    mut reader: R,
    mut writer: Option<&mut W>,
) -> Result<(bool, u64), std::io::Error> {
    let mut changed = false;
    let mut after: u64 = 0;
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        match filter_log_line(&line) {
            None => {
                changed = true;
            }
            Some(out_line) => {
                if out_line != line {
                    changed = true;
                }
                let bytes = out_line.as_bytes();
                after = after.saturating_add(bytes.len() as u64);
                if let Some(ref mut w) = writer {
                    w.write_all(bytes)?;
                }
            }
        }
    }
    if let Some(w) = writer {
        w.flush()?;
    }
    Ok((changed, after))
}

/// Strip inline image bytes / thinking_tokens from one transcript (`.log` or `.log.gz`).
pub fn compact_file(file: &Path, dry_run: bool) -> CompactOutcome {
    let gz = file
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n.ends_with(".log.gz"));
    let target = if gz {
        match strip_gz_suffix(file) {
            Some(t) => t,
            None => {
                return CompactOutcome::Skipped {
                    reason: "unreadable (invalid utf-8 path)".to_string(),
                    failed: true,
                };
            }
        }
    } else {
        file.to_path_buf()
    };

    if gz && target.exists() {
        return CompactOutcome::Skipped {
            reason: "a sibling .log exists — a resumed run wrote a newer transcript".to_string(),
            failed: false,
        };
    }

    let before = match fs::metadata(file) {
        Ok(m) => m.len(),
        Err(e) => {
            return CompactOutcome::Skipped {
                reason: format!("unreadable ({e})"),
                failed: true,
            };
        }
    };

    // Serialize concurrent compaction per transcript and use a uniquely owned temp file.
    let _lock = if dry_run {
        None
    } else {
        let mut lock_name = target.as_os_str().to_os_string();
        lock_name.push(".compact.lock");
        match fsx::acquire_file_lock(&PathBuf::from(lock_name), 5_000) {
            Ok(g) => Some(g),
            Err(e) => {
                return CompactOutcome::Skipped {
                    reason: format!("concurrent compaction in progress ({e})"),
                    failed: true,
                };
            }
        }
    };

    let tmp = fsx::unique_temp(&target);

    let res = (|| -> Result<(bool, u64), std::io::Error> {
        let src = File::open(file)?;
        let mut writer = if dry_run {
            None
        } else {
            let f = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
            Some(BufWriter::new(f))
        };
        if gz {
            let reader = BufReader::new(GzDecoder::new(src));
            stream_filter(reader, writer.as_mut())
        } else {
            let reader = BufReader::new(src);
            stream_filter(reader, writer.as_mut())
        }
    })();

    let (changed, after) = match res {
        Ok(v) => v,
        Err(e) => {
            if !dry_run {
                remove_quietly(&tmp);
            }
            return CompactOutcome::Skipped {
                reason: format!("unreadable ({e})"),
                failed: true,
            };
        }
    };

    if dry_run {
        return CompactOutcome::Compacted {
            before,
            after: if changed { after } else { before },
            changed,
        };
    }

    if !changed {
        remove_quietly(&tmp);
        return CompactOutcome::Compacted {
            before,
            after: before,
            changed: false,
        };
    }

    if !rename_with_retry(&tmp, &target) {
        remove_quietly(&tmp);
        return CompactOutcome::Skipped {
            reason: "the rename failed — the original is untouched".to_string(),
            failed: true,
        };
    }

    if gz {
        remove_quietly(file);
    }

    let after_bytes = fs::metadata(&target).map(|m| m.len()).unwrap_or(after);
    CompactOutcome::Compacted {
        before,
        after: after_bytes,
        changed: true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    #[test]
    fn compacts_base64_image_and_skips_ask_log() {
        let dir = swarm_temp_dir("compact-").unwrap();
        let results = dir.join("run1").join("results");
        fs::create_dir_all(&results).unwrap();
        let img_line = r#"{"type":"image","source":{"type":"base64","data":"AAAA"}}"#;
        let log_path = results.join("a.log");
        fs::write(&log_path, format!("{img_line}\n")).unwrap();
        fs::write(results.join("a.ask.log"), "plain qa\n").unwrap();

        let files = transcript_files(&dir);
        assert_eq!(files, vec![log_path.clone()]);

        let out = compact_file(&log_path, false);
        assert!(matches!(out, CompactOutcome::Compacted { changed: true, .. }));
        let content = fs::read_to_string(&log_path).unwrap();
        assert!(content.contains("[stripped]"));
        assert!(!content.contains("AAAA"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn compacts_gzipped_transcript_and_replaces_with_plain_log() {
        let dir = swarm_temp_dir("compact-gz-").unwrap();
        let results = dir.join("run1").join("results");
        fs::create_dir_all(&results).unwrap();
        let gz_path = results.join("a.log.gz");
        let img_line = "{\"type\":\"image\",\"source\":{\"type\":\"base64\",\"data\":\"AAAA\"}}\n";
        let mut enc = GzEncoder::new(File::create(&gz_path).unwrap(), Compression::default());
        enc.write_all(img_line.as_bytes()).unwrap();
        enc.finish().unwrap();

        let out = compact_file(&gz_path, false);
        assert!(matches!(out, CompactOutcome::Compacted { changed: true, .. }));
        assert!(!gz_path.exists());
        assert!(results.join("a.log").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
