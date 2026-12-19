use serde_json::{Map, Value, json};
use std::fs;
use std::path::{Path, PathBuf};

use crate::fsx;
use crate::results::log::stop_path;
use crate::sha1;
use crate::wsl::paths::{SERVICE_DIR, is_windows_path, wsl_to_win};
use crate::wsl_record::read_wsl_record;

fn is_valid_segment(s: &str) -> bool {
    !s.is_empty() && s != "." && s != ".." && !s.contains(['/', '\\', '\0'])
}

pub fn is_inside_path(path: &str) -> bool {
    !path.is_empty() && path.split('/').all(is_valid_segment)
}

pub fn canonical(path: &str) -> String {
    let mapped = wsl_to_win(path, "/mnt").unwrap_or_else(|| path.to_string());
    mapped.replace('\\', "/").trim_end_matches('/').to_string()
}

pub fn service_runs_root(home: &Path) -> PathBuf {
    home.join(SERVICE_DIR).join("runs")
}

pub fn service_runs_base(requester_base: &str, root: &Path) -> PathBuf {
    let base = canonical(requester_base);
    let folded = if is_windows_path(&format!("{base}/")) {
        base.to_ascii_lowercase()
    } else {
        base
    };
    let input = if folded.is_empty() { "/" } else { &folded };
    let hash = sha1::hex(input.as_bytes());
    root.join(&hash[..16])
}

pub fn service_run_dir(requester_dir: &str, root: &Path) -> Result<PathBuf, String> {
    let dir = canonical(requester_dir);
    let Some(cut) = dir.rfind('/') else {
        return Err(format!(
            "swarm: {requester_dir} does not name a results directory"
        ));
    };
    let name = &dir[cut + 1..];
    if !is_valid_segment(name) {
        return Err(format!(
            "swarm: {requester_dir} does not name a results directory"
        ));
    }
    Ok(service_runs_base(&dir[..cut], root).join(name))
}

fn list_regular_files(dir: &Path, prefix: &str, out: &mut Map<String, Value>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            list_regular_files(&path, &format!("{prefix}{name}/"), out);
        } else if meta.is_file() {
            let mtime = fsx::mtime_ms(&path).unwrap_or(0);
            out.insert(format!("{prefix}{name}"), json!([meta.len(), mtime]));
        }
    }
}

pub fn list_service_runs(root: &Path) -> Vec<Value> {
    let mut runs = Vec::new();
    let Ok(keys) = fs::read_dir(root) else {
        return runs;
    };
    for key_ent in keys.flatten() {
        let key = key_ent.file_name().to_string_lossy().into_owned();
        if !is_valid_segment(&key) {
            continue;
        }
        let Ok(names) = fs::read_dir(key_ent.path()) else {
            continue;
        };
        for name_ent in names.flatten() {
            let name = name_ent.file_name().to_string_lossy().into_owned();
            if !is_valid_segment(&name) {
                continue;
            }
            let dir = name_ent.path();
            let Ok(Some(rec)) = read_wsl_record(&dir) else {
                continue;
            };
            let Some(requester) = rec
                .get("requester")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let mut files = Map::new();
            list_regular_files(&dir, "", &mut files);
            runs.push(json!({
                "id": format!("{key}/{name}"),
                "dir": requester,
                "files": Value::Object(files),
            }));
        }
    }
    runs
}

pub fn run_dir_by_id(root: &Path, key: &str, name: &str) -> Option<PathBuf> {
    if !is_valid_segment(key) || !is_valid_segment(name) {
        return None;
    }
    let dir = root.join(key).join(name);
    fs::symlink_metadata(&dir).ok()?.is_dir().then_some(dir)
}

/// Regular file strictly inside `dir` (rejects symlinks and `..` escapes).
pub fn run_file(dir: &Path, segments: &[&str]) -> Option<PathBuf> {
    if segments.is_empty() || !segments.iter().all(|s| is_valid_segment(s)) {
        return None;
    }
    let mut file = dir.to_path_buf();
    for seg in segments {
        file.push(seg);
    }
    if !fs::symlink_metadata(&file).ok()?.is_file() {
        return None;
    }
    let real_dir = fs::canonicalize(dir).ok()?;
    let real_file = fs::canonicalize(&file).ok()?;
    real_file.starts_with(&real_dir).then_some(file)
}

pub fn stop_service_run(dir: &Path) -> bool {
    if !dir.join("run.log").exists() {
        return false;
    }
    fs::write(stop_path(dir), "").is_ok()
}
