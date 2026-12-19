use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

use crate::fsx;
use crate::results::lock::{LockError, with_engine_mutation};
use crate::runlog;
use crate::wsl_record::read_wsl_record;

#[derive(Debug, Clone)]
pub struct KeptWorktree {
    pub path: String,
    pub host: Option<String>,
}

pub fn waiver_path(dir: &Path) -> PathBuf {
    dir.join("grade-waiver.json")
}

pub fn result_path(dir: &Path, id: &str) -> PathBuf {
    dir.join("results").join(format!("{id}.json"))
}

pub fn transcript_path(dir: &Path, id: &str) -> PathBuf {
    dir.join("results").join(format!("{id}.log"))
}

pub fn init_results_dir(dir: &Path) -> Result<PathBuf, LockError> {
    with_engine_mutation(dir, true, || {
        fs::create_dir_all(dir.join("results")).map_err(|e| LockError::Io(e.to_string()))?;
        let gi = dir.join(".gitignore");
        if !gi.exists() {
            fs::write(&gi, "*\n").map_err(|e| LockError::Io(e.to_string()))?;
        }
        Ok(dir.to_path_buf())
    })
}

pub fn write_result(dir: &Path, id: &str, obj: &Value) -> Result<PathBuf, LockError> {
    with_engine_mutation(dir, true, || {
        let p = result_path(dir, id);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).map_err(|e| LockError::Io(e.to_string()))?;
        }
        let cleaned = crate::json::elide_duplicate_output(obj);
        let body = crate::json::to_pretty_js(&cleaned);
        fsx::write_text_atomic(&p, &body).map_err(|e| LockError::Io(e.to_string()))?;
        Ok(p)
    })
}

pub fn write_summary(dir: &Path, obj: &Value) -> Result<PathBuf, LockError> {
    with_engine_mutation(dir, true, || {
        let p = dir.join("summary.json");
        let body = crate::json::to_pretty_js(obj);
        fsx::write_text_atomic(&p, &body).map_err(|e| LockError::Io(e.to_string()))?;
        Ok(p)
    })
}

pub fn write_manifest_snapshot(dir: &Path, obj: &Value) -> Result<PathBuf, LockError> {
    with_engine_mutation(dir, true, || {
        let p = dir.join("manifest.json");
        let body = crate::json::to_pretty_js(obj);
        fsx::write_text_atomic(&p, &body).map_err(|e| LockError::Io(e.to_string()))?;
        Ok(p)
    })
}

pub fn read_summary(dir: &Path) -> Option<Value> {
    fsx::read_json(&dir.join("summary.json"))
}

/// Port of `readResult` (`src/results.mjs:234-242`): returns `None` when absent or corrupt;
/// restores `output` from `outputJson` when `output` was elided on write.
pub fn read_result(dir: &Path, id: &str) -> Option<Value> {
    let p = result_path(dir, id);
    let mut val = fsx::read_json(&p)?;
    if let Some(obj) = val.as_object_mut() {
        if !obj.contains_key("output") {
            if let Some(out_json) = obj.get("outputJson").cloned() {
                obj.insert("output".to_string(), Value::String(crate::json::to_string_js(&out_json)));
            }
        }
    }
    Some(val)
}

pub fn read_manifest(dir: &Path) -> Option<Value> {
    fsx::read_json(&dir.join("manifest.json"))
}

fn wsl_run_host(dir: &Path) -> Option<String> {
    read_wsl_record(dir)
        .ok()
        .flatten()
        .and_then(|rec| rec.get("host").and_then(Value::as_str).map(str::to_string))
        .filter(|s| !s.is_empty())
}

/// Port of `keptWorktreesOnDisk` from `src/results.mjs:409-417`.
pub fn kept_worktrees_on_disk(dir: &Path, heartbeat_ms: i64) -> Vec<KeptWorktree> {
    let Some(summary) = read_summary(dir) else {
        return Vec::new();
    };
    let listed: Vec<String> = summary
        .get("worktreesKept")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|wt| wt.get("path").and_then(Value::as_str))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if listed.is_empty() {
        return Vec::new();
    }
    let host = wsl_run_host(dir);
    let kept: Vec<KeptWorktree> = if host.is_some() {
        listed
            .into_iter()
            .map(|p| KeptWorktree {
                path: p,
                host: host.clone(),
            })
            .collect()
    } else {
        listed
            .into_iter()
            .filter(|p| Path::new(p).exists())
            .map(|p| KeptWorktree { path: p, host: None })
            .collect()
    };
    if kept.is_empty() {
        return Vec::new();
    }
    let live = runlog::run_liveness(dir, heartbeat_ms);
    if live.is_ended() { kept } else { Vec::new() }
}
