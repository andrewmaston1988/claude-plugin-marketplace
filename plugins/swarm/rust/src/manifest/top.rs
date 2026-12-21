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

pub use crate::host::host_id;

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
        .is_some_and(|s| !s.trim().is_empty());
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
            .filter(|s| !s.is_empty())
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn manifest_host_rejects_invalid_values() {
        let mut errs = Vec::new();
        assert_eq!(manifest_host(&json!({"host": "wsl"}), &mut errs), Some("wsl".to_string()));
        assert!(errs.is_empty());

        manifest_host(&json!({"host": "linux"}), &mut errs);
        assert!(!errs.is_empty(), "invalid host must error");
    }

    #[test]
    fn check_child_top_keys_refuses_host_and_cwd() {
        let mut errs = Vec::new();
        check_child_top_keys(&json!({"host": "wsl", "cwd": "/tmp", "tasks": []}), "child.json", &mut errs);
        assert!(errs.iter().any(|e| e.contains("host")), "got: {errs:?}");
        assert!(errs.iter().any(|e| e.contains("cwd")), "got: {errs:?}");
    }

    #[test]
    fn check_host_match_refuses_mismatched_host() {
        let mut wsl_env = HashMap::new();
        wsl_env.insert("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string());
        let win_env = HashMap::new();

        let mut errs = Vec::new();
        check_host_match(Some("windows"), &mut errs, "linux", &wsl_env);
        assert!(!errs.is_empty());

        let mut errs2 = Vec::new();
        check_host_match(Some("wsl"), &mut errs2, "win32", &win_env);
        assert!(!errs2.is_empty());

        let mut ok_errs = Vec::new();
        check_host_match(Some("wsl"), &mut ok_errs, "linux", &wsl_env);
        assert!(ok_errs.is_empty());
    }
}
