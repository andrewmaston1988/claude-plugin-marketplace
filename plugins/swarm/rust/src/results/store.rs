use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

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

pub fn read_summary(dir: &Path) -> Option<Value> {
    let raw = fs::read_to_string(dir.join("summary.json")).ok()?;
    serde_json::from_str(&raw).ok()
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
    if live.finished_ms.is_none() && live.stopped_ms.is_none() {
        Vec::new()
    } else {
        kept
    }
}
