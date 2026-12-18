use serde_json::Value;

use crate::manifest::task_policy::has_write_tools;
use crate::providers::provider_config;

/// Port of `codexModelProblem` (`src/providers.mjs:81-88`).
pub fn codex_model_problem(model: &str) -> Option<String> {
    if model.is_empty() {
        return None;
    }
    if model.contains(':') {
        return Some(format!(
            "model '{model}' carries an Ollama tag (a \":suffix\") — provider \"codex\" takes a Codex model id such as \"gpt-5\""
        ));
    }
    None
}

/// Port of `codexSandbox` (`src/codex.mjs:20-29`).
pub fn codex_sandbox(task: &Value, cfg: &Value) -> Result<String, String> {
    let pcfg = provider_config(cfg, "codex");
    let write_capable = task.get("write").and_then(Value::as_bool) == Some(true)
        || task.get("writeCapable").and_then(Value::as_bool) == Some(true)
        || task.get("worktreeName").is_some_and(|v| !v.is_null())
        || has_write_tools(task.get("allowedTools").and_then(Value::as_str));
    let sandbox = task
        .get("sandbox")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| {
            if write_capable {
                pcfg.get("sandbox")
                    .and_then(Value::as_str)
                    .unwrap_or("workspace-write")
                    .to_string()
            } else {
                "read-only".to_string()
            }
        });
    if sandbox != "read-only" && sandbox != "workspace-write" {
        return Err(format!(
            "Codex sandbox must be read-only or workspace-write, got '{sandbox}'"
        ));
    }
    Ok(sandbox)
}

/// Build `codex exec --json` argv for command-line length measurement (`src/codex.mjs:77-133`).
pub fn build_codex_argv(task: &Value, prompt: &str, cfg: &Value) -> Result<Vec<String>, String> {
    let pcfg = provider_config(cfg, "codex");
    let exe = pcfg
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("codex");
    let mut argv = vec![exe.to_string(), "exec".to_string(), "--json".to_string()];
    if let Some(model) = task.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        argv.push("--model".to_string());
        argv.push(model.to_string());
    }
    let effort = task
        .get("effort")
        .or_else(|| task.get("reasoningEffort"))
        .and_then(Value::as_str)
        .unwrap_or("medium")
        .trim();
    if !effort.is_empty() {
        argv.push("-c".to_string());
        argv.push(format!("model_reasoning_effort=\"{effort}\""));
    }
    let sandbox = codex_sandbox(task, cfg)?;
    argv.push("--sandbox".to_string());
    argv.push(sandbox.clone());
    if sandbox == "read-only"
        || (task.get("isDigest").and_then(Value::as_bool) == Some(true)
            && task.get("cwd") != task.get("originalCwd"))
    {
        argv.push("--skip-git-repo-check".to_string());
    }
    argv.push(prompt.to_string());
    Ok(argv)
}
