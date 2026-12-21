use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

use super::{check_mcp_overlaps, check_write_roots_unconfined};
use crate::paths;

const INCLUDED_IDS: &[&str] = &[
    "composer-2.5",
    "cursor-grok-4.5-low",
    "cursor-grok-4.5-medium",
    "cursor-grok-4.5-high",
    "cursor-grok-4.6-low",
    "cursor-grok-4.6-medium",
    "cursor-grok-4.6-high",
    "cursor-grok-4.6-xhigh",
    "grok-4.7-low",
    "grok-4.7-medium",
    "grok-4.7-high",
    "grok-4.7-xhigh",
];

/// Port of `parseModels` (`src/cursor.mjs:85-93`).
pub fn parse_cursor_models(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let Some((id, _)) = trimmed.split_once(" - ") else {
            continue;
        };
        if INCLUDED_IDS.contains(&id) && !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out
}

/// Port of `installCursorShellGrant` JSON merge (`src/cursor.mjs:43-66`),
/// always preserving/including `permissions.deny: []` (Stage 3c fix).
pub fn merge_cursor_shell_grant(existing: Option<&Value>) -> Value {
    let mut cfg = existing
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut perms = cfg
        .get("permissions")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut allow: Vec<Value> = perms
        .get("allow")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|e| e.as_str() != Some("Shell(*)"))
        .collect();
    allow.push(Value::String("Shell(*)".to_string()));
    let deny: Vec<Value> = perms
        .get("deny")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    perms.insert("allow".to_string(), Value::Array(allow));
    perms.insert("deny".to_string(), Value::Array(deny));
    cfg.insert("permissions".to_string(), Value::Object(perms));
    Value::Object(cfg)
}

/// Port of `validateCursorTask` (`src/cursor.mjs:138-169`).
pub fn validate_cursor_task(task: &Value, home: Option<&Path>) -> Vec<String> {
    let mut problems = Vec::new();
    if !task
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        problems.push("Cursor tasks require a non-empty model".to_string());
    }
    let off: Vec<String> = task
        .get("mcpOff")
        .or_else(|| task.get("mcp").and_then(|m| m.get("off")))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    if !off.is_empty() {
        let mut files = Vec::new();
        if let Some(h) = home.map(Path::to_path_buf).or_else(|| paths::home().ok()) {
            files.push(h.join(".cursor").join("mcp.json"));
        }
        if let Some(repo) = task
            .get("checkoutToplevel")
            .or_else(|| task.get("originalCwd"))
            .or_else(|| task.get("cwd"))
            .and_then(Value::as_str)
        {
            files.push(PathBuf::from(repo).join(".cursor").join("mcp.json"));
        }
        check_mcp_overlaps(&off, &files, "Cursor", &mut problems);
    }
    if task.get("settings").is_some() {
        problems.push("Cursor has no per-leaf settings flag — remove settings".to_string());
    }
    check_write_roots_unconfined(task, "Cursor", &mut problems);
    if task.get("effort").is_some() {
        problems.push(
            "Cursor takes effort in the model id (e.g. cursor-grok-4.6-high) — remove effort"
                .to_string(),
        );
    }
    if task.get("contextWindow").is_some() {
        problems.push(
            "Cursor does not support contextWindow — remove contextWindow".to_string(),
        );
    }
    problems
}

const NO_SHELL_ALLOW: &str = "cursor shell: no Shell(…) allow in ~/.cursor/cli-config.json — swarm grants Shell(*) to each leaf; the global deny list still applies";

/// Port of `cursorShellAllowLine` (`src/cursor.mjs:177-188`).
pub fn cursor_shell_allow_line(home: Option<&Path>) -> String {
    let Some(h) = home.map(Path::to_path_buf).or_else(|| paths::home().ok()) else {
        return NO_SHELL_ALLOW.to_string();
    };
    let file = h.join(".cursor").join("cli-config.json");
    let Ok(text) = fs::read_to_string(&file) else {
        return NO_SHELL_ALLOW.to_string();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
        return NO_SHELL_ALLOW.to_string();
    };
    let shells: Vec<&str> = parsed
        .get("permissions")
        .and_then(|p| p.get("allow"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| s.starts_with("Shell("))
                .collect()
        })
        .unwrap_or_default();
    if shells.is_empty() {
        return NO_SHELL_ALLOW.to_string();
    }
    format!(
        "cursor shell: allows {} — swarm grants Shell(*) to each leaf in its tree's .cursor/cli.json; the ~/.cursor/cli-config.json deny list still applies",
        shells.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_cursor_models_extracts_included_ids_and_drops_3p() {
        let sample = "Available models:\ncomposer-2.5 - Composer\ngrok-4.7-high - Grok\ngpt-5.3-codex - Codex\n";
        let ids = parse_cursor_models(sample);
        assert_eq!(ids, vec!["composer-2.5".to_string(), "grok-4.7-high".to_string()]);
    }

    #[test]
    fn validate_cursor_task_rejects_effort_context_window_and_settings() {
        let probs = validate_cursor_task(
            &json!({"id": "a", "effort": "high", "contextWindow": "1m", "settings": {"env": {}}}),
            None,
        );
        assert!(probs.iter().any(|p| p.contains("effort")), "got: {probs:?}");
        assert!(probs.iter().any(|p| p.contains("contextWindow")), "got: {probs:?}");
        assert!(probs.iter().any(|p| p.contains("settings")), "got: {probs:?}");
    }
}
