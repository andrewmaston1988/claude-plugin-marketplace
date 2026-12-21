use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::wsl_settings;
use crate::registry::resolve_ref;
use crate::stale_lock::read_engine_lock;
use crate::wsl_record::read_wsl_record;

pub const FORWARDED: &[&str] = &[
    "validate", "run", "ask", "prune", "wait", "models", "quota", "usage", "mcp", "plugins",
];

pub const STAYS_PUT: &str = "its trees and leaf sessions stay where they were made";

pub fn started_refusal(started: &str, remedy: &str) -> String {
    format!("this run started {started}; {remedy}")
}

fn refusal_for(where_str: &str, host: &str) -> String {
    started_refusal(
        &format!("on {where_str}"),
        &format!("host \"{host}\" cannot resume it — {STAYS_PUT}. Set a new resultsDir"),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Affinity {
    pub route: Option<&'static str>,
    pub notice: Option<String>,
    pub refusal: Option<String>,
}

fn is_started(dir: &Path) -> bool {
    dir.is_dir()
        && fs::read_dir(dir)
            .ok()
            .and_then(|mut it| it.next())
            .is_some()
}

/// Port of `affinityFor` (`src/wsl/route.mjs:76-86`).
pub fn affinity_for(results_dir: &Path, host: Option<&str>) -> Affinity {
    if !is_started(results_dir) {
        return Affinity {
            route: None,
            notice: None,
            refusal: None,
        };
    }
    let record = read_wsl_record(results_dir).ok().flatten();
    let lock_host = read_engine_lock(results_dir).and_then(|l| l.host);
    let log_host = if record.is_none() && lock_host.is_none() {
        std::fs::read_to_string(results_dir.join("run.log"))
            .ok()
            .and_then(|raw| {
                raw.lines().rev().find_map(|line| {
                    let v: Value = serde_json::from_str(line).ok()?;
                    if v.get("event").and_then(Value::as_str) == Some("run-start") {
                        v.get("host").and_then(Value::as_str).map(str::to_string)
                    } else {
                        None
                    }
                })
            })
    } else {
        None
    };
    let started_wsl = record.is_some()
        || lock_host.as_deref().is_some_and(|h| h.starts_with("wsl:"))
        || log_host.as_deref().is_some_and(|h| h.starts_with("wsl:"));
    if !started_wsl {
        if host == Some("wsl") {
            return Affinity {
                route: None,
                notice: None,
                refusal: Some(refusal_for("windows", "wsl")),
            };
        }
        return Affinity {
            route: Some("local"),
            notice: Some("resuming on Windows, where this run started".to_string()),
            refusal: None,
        };
    }
    if host == Some("windows") {
        let origin = record
            .as_ref()
            .and_then(|r| r.get("host").and_then(Value::as_str))
            .or(lock_host.as_deref())
            .or(log_host.as_deref())
            .unwrap_or("wsl");
        return Affinity {
            route: None,
            notice: None,
            refusal: Some(refusal_for(origin, "windows")),
        };
    }
    Affinity {
        route: Some("forward"),
        notice: None,
        refusal: None,
    }
}

/// Port of `shouldForward` (`src/wsl/route.mjs:54-62`).
pub fn should_forward(
    cmd: &str,
    cfg: &Value,
    platform: &str,
    env: &HashMap<String, String>,
    host: Option<&str>,
) -> Result<bool, String> {
    if host == Some("windows") {
        return Ok(false);
    }
    let Some(wsl) = wsl_settings(cfg) else {
        return Ok(false);
    };
    if !FORWARDED.contains(&cmd) {
        return Ok(false);
    }
    if platform == "win32" {
        return Ok(true);
    }
    if platform != "linux" {
        return Ok(false);
    }
    let Some(distro_env) = env.get("WSL_DISTRO_NAME").filter(|s| !s.is_empty()) else {
        return Ok(false);
    };
    if distro_env == &wsl.distro {
        return Ok(true);
    }
    Err(format!(
        "wsl.distro is \"{}\", but this session runs in \"{distro_env}\" — requests must come from Windows or that distro",
        wsl.distro
    ))
}

fn check_child_manifests(raw: &Value, manifest_path: &Path, source: &str, cwd: &Path) -> Result<(), String> {
    let Some(obj) = raw.as_object() else {
        return Ok(());
    };
    let base: PathBuf = if source == "path" {
        obj.get("cwd")
            .and_then(Value::as_str)
            .map(|c| cwd.join(c))
            .unwrap_or_else(|| cwd.to_path_buf())
    } else {
        manifest_path.parent().unwrap_or(cwd).to_path_buf()
    };
    let Some(tasks) = obj.get("tasks").and_then(Value::as_array) else {
        return Ok(());
    };
    for task in tasks {
        let Some(rel) = task.get("manifest").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let child_path = base.join(rel);
        let Ok(text) = fs::read_to_string(&child_path) else {
            continue;
        };
        let child: Value = serde_json::from_str(&text).map_err(|e| {
            format!("child manifest {} is not valid JSON — {e}", child_path.display())
        })?;
        if child.get("host").is_some() {
            return Err(format!(
                "child manifest {} may not set host — the parent owns the run",
                child_path.display()
            ));
        }
    }
    Ok(())
}

/// Port of `readManifestHost` (`src/wsl/route.mjs:38-52`).
pub fn read_manifest_host(
    cmd: &str,
    rest: &[String],
    cwd: &Path,
    state_dir: &Path,
) -> Result<Option<String>, String> {
    if cmd != "run" && cmd != "validate" {
        return Ok(None);
    }
    let Some(first) = rest.first().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let Ok(resolved) = resolve_ref(first, cwd, state_dir) else {
        return Ok(None);
    };
    let raw_text = match fs::read_to_string(&resolved.path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read {}: {e}", resolved.path.display())),
    };
    let raw: Value = serde_json::from_str(&raw_text).map_err(|e| {
        format!("manifest {} is not valid JSON — {e}", resolved.path.display())
    })?;
    check_child_manifests(&raw, &resolved.path, &resolved.source, cwd)?;
    let host = raw
        .get("host")
        .and_then(Value::as_str)
        .filter(|h| matches!(*h, "windows" | "wsl"))
        .map(str::to_string);
    Ok(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwarded_commands_are_all_in_exec_allowlist() {
        for cmd in FORWARDED {
            assert!(
                crate::wsl::exec::ALLOWED_EXEC_CMDS.contains(cmd),
                "FORWARDED command {cmd:?} missing from ALLOWED_EXEC_CMDS"
            );
        }
    }

    #[test]
    fn affinity_refuses_wsl_started_run_for_windows_host() {
        let tmp = crate::temp_dir::swarm_temp_dir("aff-wsl-").unwrap();
        std::fs::write(
            tmp.join("run.log"),
            format!("{}\n", serde_json::json!({"event": "run-start", "host": "wsl:ubuntu"})),
        )
        .unwrap();
        let aff = affinity_for(&tmp, Some("windows"));
        assert!(aff.refusal.is_some(), "WSL-started run must be refused for host=windows");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn affinity_treats_absent_dir_as_none() {
        let tmp = crate::temp_dir::swarm_temp_dir("aff-abs-").unwrap();
        let aff = affinity_for(&tmp.join("does-not-exist"), None);
        assert!(aff.route.is_none());
        assert!(aff.refusal.is_none());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_manifest_host_returns_err_on_malformed_json() {
        let tmp = crate::temp_dir::swarm_temp_dir("mhost-bad-").unwrap();
        let p = tmp.join("bad.json");
        std::fs::write(&p, "{ not valid json").unwrap();
        let rest = vec![p.to_string_lossy().into_owned()];
        let res = read_manifest_host("run", &rest, &tmp, &tmp);
        assert!(res.is_err());
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
