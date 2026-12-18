use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::paths::resolve_from;

const RUN_KEYS: &[&str] = &["resultsDir", "concurrency", "digest", "cwd", "host"];
const TOP_KEYS: &[&str] = &[
    "tasks",
    "goal",
    "timeoutMs",
    "description",
    "resultsDir",
    "concurrency",
    "digest",
    "cwd",
    "host",
];

fn check_unknown_keys(raw: &Value, where_str: &str, errors: &mut Vec<String>) {
    let Some(obj) = raw.as_object() else {
        return;
    };
    for key in obj.keys() {
        if TOP_KEYS.contains(&key.as_str()) {
            continue;
        }
        errors.push(format!(
            "{where_str}unknown top-level key '{key}' — a manifest's top level takes only {}; per-task fields go inside each task, e.g. {{\"cwd\": \"C:/code/repo\", \"tasks\": [{{\"id\": \"a\", \"prompt\": \"…\"}}]}}",
            TOP_KEYS.join(", ")
        ));
    }
}

/// Port of `manifestCwd` (`src/manifest-top.mjs:21-27`).
pub fn manifest_cwd(raw: &Value, cwd: &Path, errors: &mut Vec<String>) -> PathBuf {
    check_unknown_keys(raw, "", errors);
    let Some(val) = raw.get("cwd") else {
        return cwd.to_path_buf();
    };
    if let Some(s) = val.as_str().filter(|s| !s.is_empty()) {
        return resolve_from(cwd, s);
    }
    errors.push(format!(
        "cwd must be a non-empty path string — e.g. \"cwd\": \"C:/code/repo\" (got {})",
        crate::json::to_string_js(val)
    ));
    cwd.to_path_buf()
}

/// Port of `checkChildTopKeys` (`src/manifest-top.mjs:29-34`).
pub fn check_child_top_keys(raw: &Value, where_str: &str, errors: &mut Vec<String>) {
    for &key in RUN_KEYS {
        if raw.get(key).is_some() {
            errors.push(format!(
                "{where_str}may not set {key} — the parent owns the run"
            ));
        }
    }
    check_unknown_keys(raw, where_str, errors);
}

/// Port of `manifestHost` (`src/manifest-top.mjs:38-43`).
pub fn manifest_host(raw: &Value, errors: &mut Vec<String>) -> Option<String> {
    let val = raw.get("host")?;
    match val.as_str() {
        Some("windows") => Some("windows".to_string()),
        Some("wsl") => Some("wsl".to_string()),
        _ => {
            errors.push(format!(
                "host must be \"windows\" or \"wsl\" (got {})",
                crate::json::to_string_js(val)
            ));
            None
        }
    }
}

pub fn host_id(env: &HashMap<String, String>) -> String {
    if let Some(distro) = env.get("WSL_DISTRO_NAME").filter(|s| !s.is_empty()) {
        format!("wsl:{distro}")
    } else if cfg!(windows) {
        "windows".to_string()
    } else {
        "linux".to_string()
    }
}

/// Port of `checkHostMatch` (`src/manifest-top.mjs:45-52`).
pub fn check_host_match(
    host: Option<&str>,
    errors: &mut Vec<String>,
    platform: &str,
    env: &HashMap<String, String>,
) {
    let Some(host) = host else {
        return;
    };
    let is_wsl = env
        .get("WSL_DISTRO_NAME")
        .is_some_and(|s| !s.is_empty());
    let kind = if platform == "win32" {
        "windows"
    } else if platform == "linux" && is_wsl {
        "wsl"
    } else {
        "linux"
    };
    if host == kind {
        return;
    }
    let label = if is_wsl {
        host_id(env)
    } else {
        let hname = env
            .get("COMPUTERNAME")
            .or_else(|| env.get("HOSTNAME"))
            .map(String::as_str)
            .unwrap_or("localhost");
        format!("{platform}:{hname}")
    };
    let fix = if host == "windows" {
        "dispatch this manifest from a Windows session"
    } else {
        "set wsl.distro in ~/.swarm/config.json, or drop the key"
    };
    errors.push(format!(
        "host is \"{host}\" but this engine runs on {label} — {fix}"
    ));
}
