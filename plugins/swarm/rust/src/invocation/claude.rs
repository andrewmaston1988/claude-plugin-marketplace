use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;

use crate::config::deep_merge;
use crate::providers::provider_config;

pub const WRITE_GUARD_MATCHER: &str = "Write|Edit|NotebookEdit";
pub const CONTEXT_WINDOW_1M: &str = "1m";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub argv: Vec<String>,
    pub env: HashMap<String, String>,
    pub runner: String,
    pub parser: String,
}

/// Build the shell command string for the PreToolUse write guard (`src/write-guard.mjs:12-21`).
pub fn guard_command(wrapper_path: &Path, roots: &[String]) -> String {
    let mut parts = vec![
        format!("\"{}\"", wrapper_path.to_string_lossy()),
        "PreToolUse".to_string(),
        "allow".to_string(),
        "claude".to_string(),
        "hooks/leaf-write-guard.mjs".to_string(),
    ];
    for r in roots {
        parts.push(format!("\"{r}\""));
    }
    parts.join(" ")
}

/// Merge the engine's PreToolUse write guard ahead of any task-authored hooks (`src/write-guard.mjs:25-31`).
pub fn apply_write_guard(settings: Option<&Value>, roots: &[String], wrapper_path: &Path) -> Value {
    if roots.is_empty() {
        return settings.cloned().unwrap_or_else(|| json!({}));
    }
    let entry = json!({
        "matcher": WRITE_GUARD_MATCHER,
        "hooks": [{ "type": "command", "command": guard_command(wrapper_path, roots) }]
    });
    let mut out = settings
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut hooks = out
        .get("hooks")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut pre = vec![entry];
    if let Some(prior) = hooks.get("PreToolUse") {
        match prior {
            Value::Array(arr) => pre.extend(arr.iter().cloned()),
            other if !other.is_null() => pre.push(other.clone()),
            _ => {}
        }
    }
    hooks.insert("PreToolUse".to_string(), Value::Array(pre));
    out.insert("hooks".to_string(), Value::Object(hooks));
    Value::Object(out)
}

fn verifier_profile(task: &Value, allowed: &[String]) -> Vec<String> {
    if task.get("role").and_then(Value::as_str) != Some("verifier") {
        return Vec::new();
    }
    let mut names: Vec<String> = Vec::new();
    for t in allowed {
        let bare = match t.find('(') {
            Some(idx) if t.ends_with(')') => t[..idx].trim(),
            _ => t.trim(),
        };
        if !bare.is_empty() && !names.iter().any(|n| n == bare) {
            names.push(bare.to_string());
        }
    }
    if !names.iter().any(|n| n == "ToolSearch") {
        names.push("ToolSearch".to_string());
    }
    let mut out = vec!["--tools".to_string(), names.join(",")];
    if !names.iter().any(|n| n == "Skill") {
        out.push("--disable-slash-commands".to_string());
    }
    out
}

/// Port of `claudeCliArgs` (`src/claude-invocation.mjs:24-88`).
pub fn claude_cli_args(
    task: &Value,
    prompt: &str,
    cfg: &Value,
    one_million_env: bool,
    env: &HashMap<String, String>,
    wrapper_path: &Path,
) -> (Vec<String>, String) {
    let write_paths: Vec<String> = task
        .get("writeRoots")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("path").and_then(Value::as_str))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let task_settings = if !write_paths.is_empty() {
        apply_write_guard(task.get("settings"), &write_paths, wrapper_path)
    } else {
        task.get("settings").cloned().unwrap_or_else(|| json!({}))
    };

    let base = if one_million_env
        && cfg.get("disable1mContext").and_then(Value::as_bool) == Some(false)
    {
        json!({ "env": { "CLAUDE_CODE_DISABLE_1M_CONTEXT": "0" } })
    } else {
        json!({})
    };

    let mcp_settings = match task.get("mcpOff").and_then(Value::as_array) {
        Some(off) if !off.is_empty() => {
            let entries: Vec<Value> = off
                .iter()
                .filter_map(Value::as_str)
                .map(|s| json!({ "serverName": s }))
                .collect();
            json!({ "deniedMcpServers": entries })
        }
        _ => json!({}),
    };

    let mut leaf_map = Map::new();
    leaf_map.insert("outputStyle".to_string(), json!("default"));
    if let Some(off) = task.get("pluginsOff").and_then(Value::as_array)
        && !off.is_empty()
    {
        let mut enabled = Map::new();
        for id in off.iter().filter_map(Value::as_str) {
            enabled.insert(id.to_string(), json!(false));
        }
        leaf_map.insert("enabledPlugins".to_string(), Value::Object(enabled));
    }
    let leaf_settings = Value::Object(leaf_map);

    let settings = deep_merge(
        &deep_merge(&deep_merge(&base, &task_settings), &mcp_settings),
        &leaf_settings,
    );

    let model = task.get("model").and_then(Value::as_str).unwrap_or("");
    let cli_model = if task.get("contextWindow").and_then(Value::as_str) == Some(CONTEXT_WINDOW_1M)
    {
        format!("{model}[1m]")
    } else {
        model.to_string()
    };

    let mut allowed: Vec<String> = Vec::new();
    if let Some(raw) = task.get("allowedTools").and_then(Value::as_str) {
        for part in raw.split(',') {
            let t = part.trim();
            if !t.is_empty() && !allowed.iter().any(|x| x == t) {
                allowed.push(t.to_string());
            }
        }
    }
    let has_returns = task.get("returns").is_some_and(|v| !v.is_null());
    if has_returns && !allowed.iter().any(|x| x == "StructuredOutput") {
        allowed.push("StructuredOutput".to_string());
    }

    let effort = task
        .get("effort")
        .and_then(Value::as_str)
        .unwrap_or("medium");

    let mut args = vec![
        "-p".to_string(),
        prompt.to_string(),
        "--model".to_string(),
        cli_model.clone(),
        "--effort".to_string(),
        effort.to_string(),
        "--allowedTools".to_string(),
        allowed.join(","),
        "--settings".to_string(),
        crate::json::to_string_js(&settings),
        "--exclude-dynamic-system-prompt-sections".to_string(),
    ];
    args.extend(verifier_profile(task, &allowed));
    if let Some(resume) = task.get("resume").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        args.push("--resume".to_string());
        args.push(resume.to_string());
    }
    args.push("--output-format".to_string());
    args.push("stream-json".to_string());
    args.push("--verbose".to_string());
    if has_returns {
        args.push("--json-schema".to_string());
        args.push(crate::json::to_string_js(&task["returns"]));
    }
    if let Some(dir) = env.get("SWARM_LEAF_PLUGIN_DIR").filter(|s| !s.is_empty()) {
        args.push("--plugin-dir".to_string());
        args.push(dir.clone());
    }
    (args, cli_model)
}

/// Plain `claude -p …` for the `claude` provider (`src/claude-invocation.mjs:91-94`).
pub fn build_claude_invocation(
    task: &Value,
    prompt: &str,
    cfg: &Value,
    env: &HashMap<String, String>,
    wrapper_path: &Path,
) -> Invocation {
    let (args, _) = claude_cli_args(task, prompt, cfg, true, env, wrapper_path);
    let claude_path = cfg
        .get("claudePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude");
    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push(claude_path.to_string());
    argv.extend(args);
    Invocation {
        argv,
        env: HashMap::new(),
        runner: "claude".to_string(),
        parser: "claude".to_string(),
    }
}

/// Ollama invocation in `env` or `launch` mode (`src/providers.mjs:312-339`).
pub fn build_ollama_invocation(
    task: &Value,
    prompt: &str,
    cfg: &Value,
    env: &HashMap<String, String>,
    wrapper_path: &Path,
) -> Result<Invocation, String> {
    let ollama = provider_config(cfg, "ollama");
    let (args, cli_model) = claude_cli_args(task, prompt, cfg, false, env, wrapper_path);
    let mode = ollama.get("mode").and_then(Value::as_str).unwrap_or("env");
    if mode == "launch" {
        if task.get("contextWindow").and_then(Value::as_str) == Some(CONTEXT_WINDOW_1M) {
            return Err("contextWindow \"1m\" is unsupported with Ollama launch mode because the launcher rejects [1m] model names; use env mode or remove contextWindow".to_string());
        }
        let launch_cmd = ollama
            .get("launchCmd")
            .and_then(Value::as_str)
            .unwrap_or("");
        let mut argv = Vec::new();
        for token in launch_cmd.split_whitespace() {
            if token == "{args}" {
                argv.extend(args.iter().cloned());
            } else {
                argv.push(token.replace("{model}", &cli_model));
            }
        }
        return Ok(Invocation {
            argv,
            env: HashMap::new(),
            runner: "claude".to_string(),
            parser: "claude".to_string(),
        });
    }
    let claude_path = cfg
        .get("claudePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude");
    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push(claude_path.to_string());
    argv.extend(args);
    let mut out_env = HashMap::new();
    if let Some(url) = ollama.get("url").and_then(Value::as_str) {
        out_env.insert("ANTHROPIC_BASE_URL".to_string(), url.to_string());
    }
    if let Some(tok) = ollama.get("authToken").and_then(Value::as_str) {
        out_env.insert("ANTHROPIC_API_KEY".to_string(), tok.to_string());
    }
    if let Some(m) = task.get("model").and_then(Value::as_str) {
        out_env.insert("ANTHROPIC_MODEL".to_string(), m.to_string());
    }
    Ok(Invocation {
        argv,
        env: out_env,
        runner: "claude".to_string(),
        parser: "claude".to_string(),
    })
}
