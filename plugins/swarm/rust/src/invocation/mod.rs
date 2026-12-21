pub mod claude;
pub mod cursor;

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use crate::git::git;
use crate::manifest::task_policy::has_write_tools;
use crate::providers::provider_config;
use crate::roots::{is_under_root, normalize_for_compare};

pub use claude::{
    CONTEXT_WINDOW_1M, Invocation, WRITE_GUARD_MATCHER, apply_write_guard,
    build_claude_invocation, build_ollama_invocation, claude_cli_args, guard_command,
};
pub use cursor::{
    CursorTreeGuard, build_antigravity_invocation, build_cursor_invocation,
    resolve_antigravity_executable, resolve_cursor_executable,
};

pub struct InvocationContext<'a> {
    pub config: &'a Value,
    pub env: &'a HashMap<String, String>,
    pub plugin_root: &'a Path,
    pub schema_path: Option<&'a Path>,
    pub additional_dirs: &'a [String],
    pub executable_override: Option<&'a str>,
}

/// Port of `codexSandbox` (`src/codex.mjs:20-29`).
pub fn codex_sandbox(task: &Value, cfg: &Value) -> Result<String, String> {
    let codex_cfg = provider_config(cfg, "codex");
    let write_capable = task.get("write").and_then(Value::as_bool) == Some(true)
        || task.get("writeCapable").and_then(Value::as_bool) == Some(true)
        || task
            .get("worktreeName")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        || has_write_tools(task.get("allowedTools").and_then(Value::as_str));
    let sandbox = task
        .get("sandbox")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if write_capable {
                codex_cfg
                    .get("sandbox")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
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

fn write_target_dirs(task: &Value) -> Vec<String> {
    let Some(targets) = task.get("writeRoots").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for target in targets {
        let Some(p) = target.get("path").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if p.is_empty() {
            continue;
        }
        if target.get("kind").and_then(Value::as_str) == Some("file") {
            if let Some(parent) = Path::new(p).parent().and_then(|d| d.to_str())
                && !parent.is_empty()
            {
                out.push(parent.to_string());
            }
        } else {
            out.push(p.to_string());
        }
    }
    out
}

fn write_guard_roots_env(task: &Value) -> String {
    let paths: Vec<String> = task
        .get("writeRoots")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("path").and_then(Value::as_str).map(str::trim))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if paths.is_empty() {
        String::new()
    } else {
        serde_json::to_string(&paths).unwrap_or_default()
    }
}

fn git_path_query(cwd: &str, flag: &str) -> Option<String> {
    let r = git(&["rev-parse", "--path-format=absolute", flag], Path::new(cwd));
    let s = r.stdout.trim();
    (r.status == Some(0) && !s.is_empty()).then(|| s.to_string())
}

pub fn hook_wrapper_path(plugin_root: &Path) -> PathBuf {
    plugin_root
        .join("bin")
        .join(if cfg!(windows) { "swarm-hook.cmd" } else { "swarm-hook.sh" })
}

pub(crate) fn merge_env_sources(sources: &[Option<&Value>]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for src in sources {
        if let Some(map) = src.and_then(Value::as_object) {
            for (k, v) in map {
                if let Some(s) = v.as_str() {
                    out.insert(k.clone(), s.to_string());
                }
            }
        }
    }
    out
}

pub(crate) fn string_list(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        Some(Value::String(s)) if !s.trim().is_empty() => vec![s.trim().to_string()],
        _ => Vec::new(),
    }
}

/// Port of `buildCodexInvocation` (`src/codex.mjs:77-133`).
pub fn build_codex_invocation(
    task: &Value,
    prompt: &str,
    ctx: &InvocationContext<'_>,
) -> Result<Invocation, String> {
    let codex_cfg = provider_config(ctx.config, "codex");
    let executable = ctx
        .executable_override
        .or_else(|| {
            codex_cfg
                .get("path")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("codex");
    let session_id = task
        .get("resume")
        .or_else(|| task.get("sessionId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());

    let mut args = vec!["exec".to_string(), "--json".to_string()];
    if let Some(model) = task.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    let effort = task
        .get("effort")
        .or_else(|| task.get("reasoningEffort"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("medium");
    args.push("-c".to_string());
    args.push(format!(
        "model_reasoning_effort={}",
        serde_json::to_string(effort).unwrap_or_else(|_| format!("\"{effort}\""))
    ));

    let sandbox = codex_sandbox(task, ctx.config)?;
    args.push("--sandbox".to_string());
    args.push(sandbox.clone());

    if task.get("returns").is_some_and(|v| !v.is_null())
        && let Some(schema_path) = ctx.schema_path
    {
        args.push("--output-schema".to_string());
        args.push(schema_path.to_string_lossy().into_owned());
    }

    let add_dirs = if task.get("additionalDirs").is_some() {
        string_list(task.get("additionalDirs"))
    } else if !ctx.additional_dirs.is_empty() {
        ctx.additional_dirs.to_vec()
    } else {
        string_list(codex_cfg.get("additionalDirs"))
    };

    let mut writable = HashSet::new();
    let cwd = task.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty());
    if let Some(c) = cwd {
        writable.insert(normalize_for_compare(c));
    }
    for dir in &add_dirs {
        args.push("--add-dir".to_string());
        args.push(dir.clone());
        writable.insert(normalize_for_compare(dir));
    }

    let mut extra_dirs = write_target_dirs(task);
    if sandbox != "read-only"
        && let Some(c) = cwd
    {
        let common = git_path_query(c, "--git-common-dir");
        let own = git_path_query(c, "--git-dir");
        if let Some(ref cd) = common
            && !is_under_root(cd, c)
        {
            extra_dirs.push(cd.clone());
        }
        if let Some(ref od) = own
            && common
                .as_deref()
                .is_none_or(|cd| normalize_for_compare(od) != normalize_for_compare(cd))
            && !is_under_root(od, c)
        {
            extra_dirs.push(od.clone());
        }
    }
    for dir in extra_dirs {
        let key = normalize_for_compare(&dir);
        if writable.insert(key) {
            args.push("--add-dir".to_string());
            args.push(dir);
        }
    }

    let orig_cwd = task.get("originalCwd").and_then(Value::as_str);
    if sandbox == "read-only"
        || (task.get("isDigest").and_then(Value::as_bool) == Some(true) && cwd != orig_cwd)
    {
        args.push("--skip-git-repo-check".to_string());
    }
    if let Some(sid) = session_id {
        args.push("resume".to_string());
        args.push(sid.to_string());
    }
    args.push(prompt.to_string());

    if let Some(settings) = task.get("settings")
        && !settings.is_null()
    {
        let Some(obj) = settings.as_object() else {
            return Err("codex task.settings must be an object".to_string());
        };
        for (k, v) in obj {
            if k != "env" {
                return Err(format!(
                    "codex task.settings only supports 'env' (unsupported key '{k}')"
                ));
            }
            if !v.is_null() && !v.is_object() {
                return Err("codex task.settings.env must be an object".to_string());
            }
        }
    }

    let mut out_env = merge_env_sources(&[
        ctx.config.get("env"),
        codex_cfg.get("env"),
        task.get("settings").and_then(|s| s.get("env")),
    ]);
    out_env.insert("SWARM_WRITE_GUARD_ROOTS".to_string(), write_guard_roots_env(task));

    let mut argv = Vec::with_capacity(args.len() + 1);
    argv.push(executable.to_string());
    argv.extend(args);
    Ok(Invocation {
        argv,
        env: out_env,
        runner: "codex".to_string(),
        parser: "codex".to_string(),
    })
}

pub fn build_invocation_for_provider(
    provider: &str,
    task: &Value,
    prompt: &str,
    ctx: &InvocationContext<'_>,
) -> Result<Invocation, String> {
    let wrapper_path = hook_wrapper_path(ctx.plugin_root);
    match provider {
        "claude" => Ok(build_claude_invocation(
            task,
            prompt,
            ctx.config,
            ctx.env,
            &wrapper_path,
        )),
        "ollama" => build_ollama_invocation(task, prompt, ctx.config, ctx.env, &wrapper_path),
        "codex" => build_codex_invocation(task, prompt, ctx),
        "cursor" => build_cursor_invocation(task, prompt, ctx),
        "antigravity" => build_antigravity_invocation(task, prompt, ctx),
        other => Err(format!("provider '{other}' does not provide buildInvocation()")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::collections::HashMap;
    use std::fs;

    #[test]
    fn codex_invocation_repo_gate_schema_and_write_roots() {
        let tmp = swarm_temp_dir("codex-inv-").unwrap();
        let results = tmp.join("results");
        fs::create_dir_all(&results).unwrap();
        let report = results.join("report.md");

        let empty_cfg = json!({});
        let empty_env = HashMap::new();
        let ro = build_codex_invocation(
            &json!({
                "id": "r",
                "model": "gpt-6.1-terra",
                "cwd": tmp.to_string_lossy(),
                "allowedTools": "Read,Grep",
                "resume": "sess-1"
            }),
            "hello",
            &InvocationContext {
                config: &empty_cfg,
                env: &empty_env,
                plugin_root: tmp.as_path(),
                schema_path: None,
                additional_dirs: &[],
                executable_override: Some("codex"),
            },
        )
        .unwrap();
        let skip_positions: Vec<usize> = ro
            .argv
            .iter()
            .enumerate()
            .filter(|(_, a)| a.as_str() == "--skip-git-repo-check")
            .map(|(i, _)| i)
            .collect();
        assert_eq!(skip_positions.len(), 1);
        let resume_pos = ro.argv.iter().position(|a| a == "resume").unwrap();
        assert!(skip_positions[0] < resume_pos);
        assert!(ro.argv.windows(2).any(|w| w == ["--sandbox", "read-only"]));

        let schema_file = results.join("w.schema.json");
        let wr = build_codex_invocation(
            &json!({
                "id": "w",
                "model": "gpt-6.1-terra",
                "cwd": tmp.to_string_lossy(),
                "allowedTools": "Read,Edit",
                "returns": {"type": "object"},
                "writeRoots": [{ "path": report.to_string_lossy(), "kind": "file" }],
                "resume": "sess-2"
            }),
            "edit",
            &InvocationContext {
                config: &empty_cfg,
                env: &empty_env,
                plugin_root: tmp.as_path(),
                schema_path: Some(schema_file.as_path()),
                additional_dirs: &[],
                executable_override: Some("codex"),
            },
        )
        .unwrap();
        assert!(!wr.argv.iter().any(|a| a == "--skip-git-repo-check"));
        let schema_pos = wr.argv.iter().position(|a| a == "--output-schema").unwrap();
        let wr_resume = wr.argv.iter().position(|a| a == "resume").unwrap();
        assert!(schema_pos < wr_resume);

        let bad = build_codex_invocation(
            &json!({
                "id": "b",
                "model": "gpt-6.1-terra",
                "cwd": tmp.to_string_lossy(),
                "sandbox": "danger-full-access"
            }),
            "x",
            &InvocationContext {
                config: &empty_cfg,
                env: &empty_env,
                plugin_root: tmp.as_path(),
                schema_path: None,
                additional_dirs: &[],
                executable_override: Some("codex"),
            },
        );
        assert!(bad.is_err());

        let _ = fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
#[path = "invocation_tests.rs"]
mod extra_tests;
