use serde_json::Value;
use std::collections::HashMap;

use super::catalog::read_claude_catalog;
use crate::providers::provider_config;

fn nearest_ids(model: &str, ids: &[String]) -> Vec<String> {
    let word = model.to_ascii_lowercase();
    let near: Vec<String> = ids
        .iter()
        .filter(|id| id.to_ascii_lowercase().contains(&word))
        .take(5)
        .cloned()
        .collect();
    if near.is_empty() {
        ids.iter().take(5).cloned().collect()
    } else {
        near
    }
}

/// Port of `claudeModelProblem` (`src/providers.mjs:61-69`).
pub fn claude_model_problem(model: &str, env: &HashMap<String, String>) -> Option<String> {
    if model.ends_with("[1m]") {
        return Some(format!(
            "model '{model}' carries the \"[1m]\" window suffix — drop it and set \"contextWindow\": \"1m\" beside \"model\"; dispatch appends the suffix itself"
        ));
    }
    let catalog = read_claude_catalog(env);
    let ids: Vec<String> = catalog
        .iter()
        .filter_map(|r| r.get("model").and_then(Value::as_str).map(str::to_string))
        .collect();
    if ids.is_empty() || ids.iter().any(|id| id == model) {
        return None;
    }
    Some(format!(
        "model '{model}' is not in the claude catalog — provider \"claude\" takes a full catalog id; nearest: {}",
        nearest_ids(model, &ids).join(", ")
    ))
}

/// Port of `ollamaTranscriptRunner` (`src/providers.mjs:343-349`).
pub fn ollama_transcript_runner(cfg: &Value) -> String {
    let ollama = provider_config(cfg, "ollama");
    if ollama.get("mode").and_then(Value::as_str) != Some("launch") {
        return "claude".to_string();
    }
    let first = ollama
        .get("launchCmd")
        .and_then(Value::as_str)
        .unwrap_or("")
        .split_whitespace()
        .next()
        .unwrap_or("");
    let base = first.rsplit(['/', '\\']).next().unwrap_or("");
    let stem = base
        .strip_suffix(".exe")
        .or_else(|| base.strip_suffix(".EXE"))
        .or_else(|| base.strip_suffix(".cmd"))
        .or_else(|| base.strip_suffix(".CMD"))
        .or_else(|| base.strip_suffix(".bat"))
        .or_else(|| base.strip_suffix(".BAT"))
        .or_else(|| base.strip_suffix(".com"))
        .or_else(|| base.strip_suffix(".COM"))
        .unwrap_or(base);
    if stem.eq_ignore_ascii_case("claude") {
        "claude".to_string()
    } else if stem.is_empty() {
        "unknown".to_string()
    } else {
        stem.to_string()
    }
}

fn claude_cli_args(task: &Value, prompt: &str) -> (Vec<String>, String) {
    let raw_model = task.get("model").and_then(Value::as_str).unwrap_or("");
    let cli_model = if task.get("contextWindow").and_then(Value::as_str) == Some("1m") {
        format!("{raw_model}[1m]")
    } else {
        raw_model.to_string()
    };
    let mut args = vec![
        "-p".to_string(),
        prompt.to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--model".to_string(),
        cli_model.clone(),
    ];
    if let Some(tools) = task.get("allowedTools").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        args.push("--allowedTools".to_string());
        args.push(tools.to_string());
    }
    if let Some(eff) = task.get("effort").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        args.push("--effort".to_string());
        args.push(eff.to_string());
    }
    (args, cli_model)
}

pub fn build_claude_argv(task: &Value, prompt: &str, cfg: &Value) -> Vec<String> {
    let exe = cfg
        .get("claudePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude");
    let (args, _) = claude_cli_args(task, prompt);
    let mut argv = vec![exe.to_string()];
    argv.extend(args);
    argv
}

pub fn build_ollama_argv(task: &Value, prompt: &str, cfg: &Value) -> Result<Vec<String>, String> {
    let ollama = provider_config(cfg, "ollama");
    let (args, cli_model) = claude_cli_args(task, prompt);
    if ollama.get("mode").and_then(Value::as_str) == Some("launch") {
        if task.get("contextWindow").and_then(Value::as_str) == Some("1m") {
            return Err("contextWindow \"1m\" is unsupported with Ollama launch mode because the launcher rejects [1m] model names; use env mode or remove contextWindow".to_string());
        }
        let mut argv = Vec::new();
        for tok in ollama
            .get("launchCmd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .split_whitespace()
        {
            if tok == "{args}" {
                argv.extend(args.iter().cloned());
            } else {
                argv.push(tok.replace("{model}", &cli_model));
            }
        }
        return Ok(argv);
    }
    let exe = cfg
        .get("claudePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude");
    let mut argv = vec![exe.to_string()];
    argv.extend(args);
    Ok(argv)
}
