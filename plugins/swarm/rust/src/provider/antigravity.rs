use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::manifest::task_policy::has_write_tools;
use crate::paths;
use crate::roots::normalize_for_compare;

const SHELL_GRANT_SETTINGS: &str = r#"{"permissions":{"allow":["command(*)"]}}"#;

fn is_gemini4_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("gemini-4-") else {
        return false;
    };
    let Some((tier, effort)) = rest.split_once('-') else {
        return false;
    };
    matches!(tier, "neon" | "carbon" | "hydrogen")
        && matches!(effort, "low" | "medium" | "high" | "xhigh")
}

/// Port of `parseModels` (`src/antigravity.mjs:17-24`).
pub fn parse_antigravity_models(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        let Some((id, _)) = trimmed.split_once('\t') else {
            continue;
        };
        if is_gemini4_id(id) && !out.iter().any(|x| x == id) {
            out.push(id.to_string());
        }
    }
    out
}

/// Port of `buildAntigravityArgs` (`src/antigravity.mjs:55-81`).
pub fn build_antigravity_args(task: &Value, prompt: &str) -> Vec<String> {
    let model = task.get("model").and_then(Value::as_str).unwrap_or("");
    let mut args = vec![
        "-p".to_string(),
        prompt.to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--model".to_string(),
        model.to_string(),
        "--sandbox".to_string(),
        "--disable-slash-commands".to_string(),
    ];
    if has_write_tools(task.get("allowedTools").and_then(Value::as_str)) {
        args.push("--settings".to_string());
        args.push(SHELL_GRANT_SETTINGS.to_string());
    }
    if let Some(sid) = task.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        args.push("--resume".to_string());
        args.push(sid.to_string());
    }
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(cwd) = task.get("cwd").and_then(Value::as_str) {
        seen.insert(normalize_for_compare(cwd));
    }
    if let Some(out_dir) = task.get("outputDir").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        let key = normalize_for_compare(out_dir);
        if seen.insert(key) {
            args.push("--add-dir".to_string());
            args.push(out_dir.to_string());
        }
    }
    args
}

/// Port of `validateAntigravityTask` (`src/antigravity.mjs:86-149`).
pub fn validate_antigravity_task(task: &Value, home: Option<&Path>) -> Vec<String> {
    let mut problems = Vec::new();
    if !task
        .get("model")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        problems.push("Antigravity tasks require a non-empty model".to_string());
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
            files.push(h.join(".gemini").join("config").join("mcp_config.json"));
        }
        if let Some(repo) = task
            .get("checkoutToplevel")
            .or_else(|| task.get("originalCwd"))
            .or_else(|| task.get("cwd"))
            .and_then(Value::as_str)
        {
            files.push(PathBuf::from(repo).join(".agents").join("mcp_config.json"));
        }
        for file in &files {
            let text = match fs::read_to_string(file) {
                Ok(t) => t,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => {
                    problems.push(format!("Cannot read Antigravity MCP config {}: {e}", file.display()));
                    continue;
                }
            };
            if text.trim().is_empty() {
                continue;
            }
            let Ok(parsed) = serde_json::from_str::<Value>(&text) else {
                problems.push(format!("Cannot read Antigravity MCP config {}: invalid JSON", file.display()));
                continue;
            };
            if let Some(servers) = parsed.get("mcpServers").and_then(Value::as_object) {
                let overlap: Vec<&str> = off
                    .iter()
                    .filter(|n| servers.contains_key(n.as_str()))
                    .map(String::as_str)
                    .collect();
                if !overlap.is_empty() {
                    problems.push(format!(
                        "Antigravity cannot switch MCP off: {} present in {}",
                        overlap.join(", "),
                        file.display()
                    ));
                }
            }
        }
    }
    if let Some(settings) = task.get("settings") {
        if let Some(obj) = settings.as_object() {
            let refused: Vec<String> = obj
                .keys()
                .filter(|k| k.as_str() != "env")
                .map(|k| format!("'{k}'"))
                .collect();
            if !refused.is_empty() {
                problems.push(format!(
                    "Antigravity tasks accept only settings.env — remove {}",
                    refused.join(", ")
                ));
            }
            if let Some(env_val) = obj.get("env") {
                if !env_val.is_object() {
                    problems.push(
                        r#"Antigravity settings.env must be a JSON object — e.g. "settings": {"env": {"X": "1"}}"#.to_string(),
                    );
                }
            }
        } else {
            problems.push(
                r#"Antigravity settings must be a JSON object — e.g. "settings": {"env": {"X": "1"}}"#.to_string(),
            );
        }
    }
    if task.get("effort").is_some() {
        problems.push(
            "Antigravity takes effort in the model id (e.g. gemini-4-neon-high) — remove effort"
                .to_string(),
        );
    }
    if task.get("contextWindow").is_some() {
        problems.push(
            "Antigravity Gemini 4 models already run at 1M context — remove contextWindow"
                .to_string(),
        );
    }
    if let (Some(orig), Some(cwd)) = (
        task.get("originalCwd").and_then(Value::as_str),
        task.get("cwd").and_then(Value::as_str),
    ) {
        if task.get("worktreeName").is_none()
            && normalize_for_compare(cwd) == normalize_for_compare(orig)
        {
            problems.push(
                "Antigravity leaves always write, so they need a scheduler tree — it cannot run in the live checkout".to_string(),
            );
        }
    }
    problems
}
