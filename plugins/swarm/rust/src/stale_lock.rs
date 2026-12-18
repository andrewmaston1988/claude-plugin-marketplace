use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::clock;
use crate::fsx;
use crate::process;
use crate::results::log::read_heartbeat;

const MUTATION_LOCK: &str = ".engine-claim.lock";
const STARTUP_EVENTS: &[&str] = &["run-start", "bases"];

#[derive(Debug, Clone)]
pub struct LockOwner {
    pub pid: Option<u32>,
    pub host: Option<String>,
    pub mtime_ms: i64,
}

pub fn engine_lock_path(dir: &Path) -> PathBuf {
    dir.join("engine.lock")
}

/// Port of `readEngineLock(dir)` (`src/engine-lock.mjs:34-36` + `src/lock-file.mjs`).
pub fn read_engine_lock(dir: &Path) -> Option<LockOwner> {
    let path = engine_lock_path(dir);
    let mtime_ms = fsx::mtime_ms(&path)?;
    let text = fs::read_to_string(&path).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Some(LockOwner {
            pid: None,
            host: None,
            mtime_ms,
        });
    }
    let mut parts = trimmed.split_whitespace();
    let pid = parts.next().and_then(|s| s.parse::<u32>().ok());
    let host = parts.find_map(|tok| tok.strip_prefix("host=").map(str::to_string));
    Some(LockOwner {
        pid,
        host,
        mtime_ms,
    })
}

fn current_host_id() -> String {
    if let Ok(distro) = std::env::var("WSL_DISTRO_NAME") {
        let trimmed = distro.trim();
        if !trimmed.is_empty() {
            return format!("wsl:{}", trimmed.to_ascii_lowercase());
        }
    }
    if cfg!(windows) {
        "win".to_string()
    } else if cfg!(target_os = "macos") {
        "darwin".to_string()
    } else {
        "linux".to_string()
    }
}

/// Port of `engineClaimStale(dir, owner, opts)` (`src/engine-lock.mjs:47-72`).
pub fn engine_claim_stale(dir: &Path, owner: &LockOwner, heartbeat_ms: i64) -> bool {
    engine_claim_stale_at(dir, owner, heartbeat_ms, clock::now_ms(), &current_host_id())
}

pub fn engine_claim_stale_at(
    dir: &Path,
    owner: &LockOwner,
    heartbeat_ms: i64,
    now: i64,
    self_host: &str,
) -> bool {
    let bound = heartbeat_ms * 3;
    let Some(pid) = owner.pid else {
        return now - owner.mtime_ms >= bound;
    };
    let foreign = match owner.host.as_deref() {
        Some(h) => h != self_host,
        None => self_host.starts_with("wsl:"),
    };
    if !foreign && process::is_alive(pid) {
        return false;
    }
    let hb = read_heartbeat(dir);
    if foreign {
        return now - owner.mtime_ms >= bound
            && hb.as_ref().is_none_or(|h| now - h.mtime_ms >= bound);
    }
    let Some(hb) = hb else {
        return true;
    };
    if now - hb.mtime_ms >= bound {
        return true;
    }
    hb.pid != Some(pid)
}

fn startup_only_log(text: &str) -> bool {
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let ev = obj.get("event").and_then(Value::as_str).unwrap_or("");
        if !STARTUP_EVENTS.contains(&ev) {
            return false;
        }
    }
    true
}

fn is_lock_scratch(name: &str) -> bool {
    name.starts_with("engine.lock.tmp-") || name.starts_with("engine.lock.stale-")
}

/// Port of `unstartedRunSkeleton(dir, { heartbeatMs })` (`src/engine-lock.mjs:92-127`).
pub fn unstarted_run_skeleton(dir: &Path, heartbeat_ms: i64) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return false;
        };
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else {
            return false;
        };
        if name == ".gitignore"
            || name == MUTATION_LOCK
            || name == "bases.json"
            || name == "manifest.json"
            || name == "wsl.json"
            || is_lock_scratch(name)
        {
            if !meta.is_file() {
                return false;
            }
        } else if name == "results" {
            if !meta.is_dir() {
                return false;
            }
            let Ok(mut inner) = fs::read_dir(&path) else {
                return false;
            };
            if inner.next().is_some() {
                return false;
            }
        } else if name == "engine.lock" {
            let Some(owner) = read_engine_lock(dir) else {
                return false;
            };
            if !engine_claim_stale(dir, &owner, heartbeat_ms) {
                return false;
            }
        } else if name == "run.log" {
            if !meta.is_file() {
                return false;
            }
            let Ok(text) = fs::read_to_string(&path) else {
                return false;
            };
            if !startup_only_log(&text) {
                return false;
            }
        } else {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;

    #[test]
    fn skeleton_accepts_startup_only_and_rejects_leaf_events() {
        let dir = swarm_temp_dir("skeleton-").unwrap();
        fs::create_dir_all(dir.join("results")).unwrap();
        fs::write(dir.join("run.log"), "{\"event\":\"run-start\"}\n{\"event\":\"bases\"}\n").unwrap();
        assert!(unstarted_run_skeleton(&dir, 15_000));

        fs::write(dir.join("run.log"), "{\"event\":\"run-start\"}\n{\"event\":\"task-start\"}\n").unwrap();
        assert!(!unstarted_run_skeleton(&dir, 15_000));
        let _ = fs::remove_dir_all(&dir);
    }
}
