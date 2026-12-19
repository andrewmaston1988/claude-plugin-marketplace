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
