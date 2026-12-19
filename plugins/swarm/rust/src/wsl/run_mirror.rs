use serde_json::{Map, Value, json};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use crate::fsx;
use crate::http::client::HttpClient;
use crate::wsl::run_dirs::is_inside_path;

pub const MIRROR_MARK: &str = ".wsl-mirror.json";

#[derive(Debug, Clone)]
pub struct MirrorMark {
    pub id: String,
    pub files: Map<String, Value>,
}

pub fn read_mirror_mark(dir: &Path) -> Option<MirrorMark> {
    let raw = fs::read_to_string(dir.join(MIRROR_MARK)).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let id = val.get("id").and_then(Value::as_str)?.to_string();
    let files = val
        .get("files")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    Some(MirrorMark { id, files })
}

fn claimable(dir: &Path) -> bool {
    if read_mirror_mark(dir).is_some() {
        return true;
    }
    match fs::read_dir(dir) {
        Ok(mut it) => it.next().is_none(),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

fn set_mtime_ms(path: &Path, mtime_ms: i64) {
    if mtime_ms <= 0 {
        return;
    }
    if let Ok(file) = OpenOptions::new().write(true).open(path) {
        let ts = UNIX_EPOCH + Duration::from_millis(mtime_ms as u64);
        let _ = file.set_modified(ts);
    }
}

fn same_stamp(a: Option<&Value>, b: &Value) -> bool {
    let (Some(aa), Some(bb)) = (a.and_then(Value::as_array), b.as_array()) else {
        return false;
    };
    aa.len() == 2 && bb.len() == 2 && aa[0] == bb[0] && aa[1] == bb[1]
}

fn encode_uri_segment(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn run_file_url(base: &str, id: &str, rel: &str) -> String {
    let segs: Vec<String> = id
        .split('/')
        .chain(rel.split('/'))
        .map(encode_uri_segment)
        .collect();
    format!("{}/runs/{}", base.trim_end_matches('/'), segs.join("/"))
}

#[derive(Debug, Clone, Default)]
pub struct MirrorSummary {
    pub mirrored: Vec<PathBuf>,
    pub skipped: Vec<(String, String)>,
}

/// Mirror all service runs into their requester-spelled local directories, preserving
/// exact file bytes and mtimes (`src/wsl/run-mirror.mjs:60-81`).
pub async fn mirror_runs(base: &str, token: &str) -> Result<MirrorSummary, String> {
    let client = HttpClient::new();
    let headers = vec![("Authorization".to_string(), format!("Bearer {token}"))];
    let url = format!("{}/runs", base.trim_end_matches('/'));
    let resp = client
        .get(&url, &headers, Duration::from_secs(5))
        .await?;
    if resp.status < 200 || resp.status >= 300 {
        return Err(format!("GET /runs failed: HTTP {}", resp.status));
    }
    let parsed: Value = serde_json::from_slice(&resp.body).map_err(|e| format!("parse /runs: {e}"))?;
    let runs = parsed
        .get("runs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut summary = MirrorSummary::default();
    for run in runs {
        let Some(dir_str) = run.get("dir").and_then(Value::as_str) else {
            summary.skipped.push(("(missing)".to_string(), "not a path this machine can hold".to_string()));
            continue;
        };
        let Some(id) = run.get("id").and_then(Value::as_str) else {
            summary.skipped.push((dir_str.to_string(), "missing run id".to_string()));
            continue;
        };
        let Some(files) = run.get("files").and_then(Value::as_object) else {
            summary.skipped.push((dir_str.to_string(), "missing files map".to_string()));
            continue;
        };
        let dir = PathBuf::from(dir_str);
        if !dir.is_absolute() {
            summary.skipped.push((dir_str.to_string(), "not a path this machine can hold".to_string()));
            continue;
        }
        if !claimable(&dir) {
            summary.skipped.push((dir_str.to_string(), "it holds a run that is not a WSL mirror".to_string()));
            continue;
        }
        let had = read_mirror_mark(&dir).map(|m| m.files).unwrap_or_default();
        let mut failed: Option<String> = None;
        for (rel, stamp) in files {
            if !is_inside_path(rel) || rel == MIRROR_MARK {
                continue;
            }
            let file = dir.join(rel);
            if same_stamp(had.get(rel), stamp) && file.exists() {
                continue;
            }
            let furl = run_file_url(base, id, rel);
            match client
                .get(&furl, &headers, Duration::from_secs(30))
                .await
            {
                Ok(r) if (200..300).contains(&r.status) => {
                    if let Some(p) = file.parent() {
                        let _ = fs::create_dir_all(p);
                    }
                    let tmp = fsx::unique_temp(&file);
                    if let Err(e) = fs::write(&tmp, &r.body).and_then(|_| fs::rename(&tmp, &file)) {
                        let _ = fs::remove_file(&tmp);
                        failed = Some(format!("write {}: {e}", file.display()));
                        break;
                    }
                    if let Some(ms) = stamp.as_array().and_then(|a| a.get(1)).and_then(Value::as_i64) {
                        set_mtime_ms(&file, ms);
                    }
                }
                Ok(r) => {
                    failed = Some(format!("HTTP {}", r.status));
                    break;
                }
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        if let Some(reason) = failed {
            summary.skipped.push((dir_str.to_string(), reason));
            continue;
        }
        for old_rel in had.keys() {
            if !files.contains_key(old_rel) && is_inside_path(old_rel) {
                let _ = fs::remove_file(dir.join(old_rel));
            }
        }
        let _ = fs::create_dir_all(&dir);
        let mark_body = crate::json::to_pretty_js(&json!({ "id": id, "files": files }));
        let _ = fsx::write_text_atomic(&dir.join(MIRROR_MARK), &mark_body);
        summary.mirrored.push(dir);
    }
    Ok(summary)
}

/// Ask the service to stop the run mirrored at `dir` (`POST /v1/runs/<key>/<name>/stop`).
pub async fn stop_mirrored_run(dir: &Path, base: &str, token: &str) -> Result<(), String> {
    let mark = read_mirror_mark(dir)
        .ok_or_else(|| format!("{} names no run", dir.join(MIRROR_MARK).display()))?;
    let segs: Vec<String> = mark.id.split('/').map(encode_uri_segment).collect();
    let url = format!("{}/runs/{}/stop", base.trim_end_matches('/'), segs.join("/"));
    let client = HttpClient::new();
    let headers = vec![("Authorization".to_string(), format!("Bearer {token}"))];
    let resp = client
        .post(&url, &headers, Vec::new(), Duration::from_secs(10))
        .await?;
    if resp.status < 200 || resp.status >= 300 {
        let msg = serde_json::from_slice::<Value>(&resp.body)
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {}", resp.status));
        return Err(msg);
    }
    Ok(())
}
