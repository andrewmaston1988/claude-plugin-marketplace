use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::invocation::{Invocation, InvocationContext, string_list};
use crate::manifest::task_policy::has_write_tools;
use crate::process::win_cmd::resolve_executable;
use crate::providers::provider_config;
use crate::roots::normalize_for_compare;

const AGY_SHELL_GRANT_SETTINGS: &str = r#"{"permissions":{"allow":["command(*)"]}}"#;

fn cursor_version_key(name: &str) -> Option<u64> {
    let parts: Vec<&str> = name.split('-').collect();
    if parts.len() < 2 {
        return None;
    }
    let hex = parts.last()?;
    if hex.is_empty() || !hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return None;
    }
    let date: Vec<u64> = parts[0]
        .split('.')
        .map(|p| p.parse().ok())
        .collect::<Option<_>>()?;
    if date.len() != 3 {
        return None;
    }
    let (h, mi, s) = if parts.len() == 5 {
        (
            parts[1].parse::<u64>().ok()?,
            parts[2].parse::<u64>().ok()?,
            parts[3].parse::<u64>().ok()?,
        )
    } else if parts.len() == 2 {
        (0, 0, 0)
    } else {
        return None;
    };
    Some((((((date[0] * 100 + date[1]) * 100 + date[2]) * 100 + h) * 100 + mi) * 100) + s)
}

/// Port of `resolveCursorExecutable` (`src/cursor.mjs:106-124`).
pub fn resolve_cursor_executable(env: &HashMap<String, String>) -> Result<(PathBuf, PathBuf), String> {
    let base = if cfg!(windows) {
        let lad = env
            .get("LOCALAPPDATA")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Cursor agent not found: LOCALAPPDATA is unset — install the Cursor Agent CLI (https://cursor.com/install)".to_string())?;
        PathBuf::from(lad)
    } else if let Some(xdg) = env.get("XDG_DATA_HOME").filter(|s| !s.is_empty()) {
        PathBuf::from(xdg)
    } else {
        env.get("HOME")
            .or_else(|| env.get("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".local")
            .join("share")
    };
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let versions = base.join("cursor-agent").join("versions");
    let mut best: Option<(u64, String)> = None;
    if let Ok(entries) = fs::read_dir(&versions) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(key) = cursor_version_key(&name)
                && versions.join(&name).join(node_name).exists()
                && best.as_ref().is_none_or(|(bk, _)| key > *bk)
            {
                best = Some((key, name));
            }
        }
    }
    let Some((_, name)) = best else {
        return Err(format!(
            "Cursor agent not found under {} — install the Cursor Agent CLI (https://cursor.com/install)",
            versions.display()
        ));
    };
    let dir = versions.join(name);
    Ok((dir.join(node_name), dir.join("index.js")))
}

/// Port of `buildCursorArgs` + invocation (`src/cursor.mjs:128-133,260-285`).
pub fn build_cursor_invocation(
    task: &Value,
    prompt: &str,
    ctx: &InvocationContext<'_>,
) -> Result<Invocation, String> {
    let mut argv = if let Some(exe) = ctx.executable_override {
        vec![exe.to_string()]
    } else {
        let (node, script) = resolve_cursor_executable(ctx.env)?;
        vec![
            node.to_string_lossy().into_owned(),
            script.to_string_lossy().into_owned(),
        ]
    };
    let model = task.get("model").and_then(Value::as_str).unwrap_or("");
    let tree = task.get("cwd").and_then(Value::as_str).unwrap_or("");
    argv.extend([
        "-p".to_string(),
        prompt.to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--model".to_string(),
        model.to_string(),
        "--workspace".to_string(),
        tree.to_string(),
        "--trust".to_string(),
    ]);
    if let Some(sid) = task
        .get("resume")
        .or_else(|| task.get("sessionId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        argv.push("--resume".to_string());
        argv.push(sid.to_string());
    }
    Ok(Invocation {
        argv,
        env: HashMap::new(),
        runner: "cursor".to_string(),
        parser: "cursor".to_string(),
    })
}

/// RAII restore guard for `<tree>/.cursor/{hooks.json,cli.json}` (`src/cursor.mjs:16-73`).
pub struct CursorTreeGuard {
    dir: PathBuf,
    had_dir: bool,
    hooks_file: PathBuf,
    orig_hooks: Option<Vec<u8>>,
    cli_file: PathBuf,
    orig_cli: Option<Vec<u8>>,
}

impl CursorTreeGuard {
    pub fn install(tree: &Path, wrapper_path: &Path) -> Result<Self, String> {
        let dir = tree.join(".cursor");
        let had_dir = dir.exists();
        let hooks_file = dir.join("hooks.json");
        let cli_file = dir.join("cli.json");
        let orig_hooks = fs::read(&hooks_file).ok();
        let orig_cli = fs::read(&cli_file).ok();

        let mut hooks_cfg: Value = orig_hooks
            .as_deref()
            .and_then(|b| serde_json::from_slice(b).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({ "version": 1, "hooks": {} }));
        let call = if cfg!(windows) { "& " } else { "" };
        let cmd = format!(
            "{call}\"{}\" PreToolUse deny cursor hooks/leaf-guard.mjs",
            wrapper_path.to_string_lossy().replace('\\', "/")
        );
        if !hooks_cfg.get("version").is_some_and(|v| !v.is_null()) {
            hooks_cfg["version"] = json!(1);
        }
        if !hooks_cfg.get("hooks").is_some_and(Value::is_object) {
            hooks_cfg["hooks"] = json!({});
        }
        let mut before = hooks_cfg["hooks"]
            .get("beforeShellExecution")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        before.push(json!({ "command": cmd }));
        hooks_cfg["hooks"]["beforeShellExecution"] = Value::Array(before);

        let mut cli_cfg: Value = orig_cli
            .as_deref()
            .and_then(|b| serde_json::from_slice(b).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}));
        let perms = cli_cfg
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
            .filter(|v| v.as_str() != Some("Shell(*)"))
            .collect();
        allow.push(json!("Shell(*)"));
        let deny = perms
            .get("deny")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        cli_cfg["permissions"] = json!({ "allow": allow, "deny": deny });

        fs::create_dir_all(&dir).map_err(|e| format!("create .cursor dir: {e}"))?;
        fs::write(&hooks_file, serde_json::to_string_pretty(&hooks_cfg).unwrap())
            .map_err(|e| format!("write .cursor/hooks.json: {e}"))?;
        fs::write(&cli_file, serde_json::to_string_pretty(&cli_cfg).unwrap())
            .map_err(|e| format!("write .cursor/cli.json: {e}"))?;

        Ok(Self {
            dir,
            had_dir,
            hooks_file,
            orig_hooks,
            cli_file,
            orig_cli,
        })
    }

    pub fn restore(self) {
        drop(self);
    }
}

impl Drop for CursorTreeGuard {
    fn drop(&mut self) {
        if let Some(ref bytes) = self.orig_cli {
            let _ = fs::write(&self.cli_file, bytes);
        } else {
            let _ = fs::remove_file(&self.cli_file);
        }
        if let Some(ref bytes) = self.orig_hooks {
            let _ = fs::write(&self.hooks_file, bytes);
        } else {
            let _ = fs::remove_file(&self.hooks_file);
        }
        if !self.had_dir && self.orig_cli.is_none() && self.orig_hooks.is_none() {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

/// Port of `resolveAntigravityExecutable` (`src/antigravity.mjs:27-47`).
pub fn resolve_antigravity_executable(
    configured: Option<&str>,
    env: &HashMap<String, String>,
) -> Result<String, String> {
    let target = configured.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("agy");
    if target != "agy" || !cfg!(windows) {
        return Ok(target.to_string());
    }
    let resolved = resolve_executable("agy", None);
    if resolved != "agy" && Path::new(&resolved).exists() {
        return Ok(resolved);
    }
    if let Some(lad) = env.get("LOCALAPPDATA").filter(|s| !s.is_empty()) {
        let fallback = PathBuf::from(lad).join("agy").join("bin").join("agy.exe");
        if fallback.exists() {
            return Ok(fallback.to_string_lossy().into_owned());
        }
    }
    Err("Antigravity CLI (agy) not found on PATH or under %LOCALAPPDATA%\\agy\\bin\\agy.exe — install the Antigravity CLI".to_string())
}

/// Port of `buildAntigravityArgs` + invocation (`src/antigravity.mjs:55-81,198-220`).
pub fn build_antigravity_invocation(
    task: &Value,
    prompt: &str,
    ctx: &InvocationContext<'_>,
) -> Result<Invocation, String> {
    let agy_cfg = provider_config(ctx.config, "antigravity");
    let exe = match ctx.executable_override {
        Some(e) => e.to_string(),
        None => resolve_antigravity_executable(
            agy_cfg.get("path").and_then(Value::as_str),
            ctx.env,
        )?,
    };
    let model = task.get("model").and_then(Value::as_str).unwrap_or("");
    let mut argv = vec![
        exe,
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
        argv.push("--settings".to_string());
        argv.push(AGY_SHELL_GRANT_SETTINGS.to_string());
    }
    if let Some(sid) = task
        .get("resume")
        .or_else(|| task.get("sessionId"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        argv.push("--resume".to_string());
        argv.push(sid.to_string());
    }
    if task.get("returns").is_some_and(|v| !v.is_null())
        && let Some(schema_path) = ctx.schema_path
    {
        argv.push("--json-schema".to_string());
        argv.push(schema_path.to_string_lossy().into_owned());
    }
    let mut seen = HashSet::new();
    if let Some(cwd) = task.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        seen.insert(normalize_for_compare(cwd));
    }
    let mut raw_dirs = string_list(task.get("additionalDirs"));
    raw_dirs.extend(ctx.additional_dirs.iter().cloned());
    if let Some(od) = task.get("outputDir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        raw_dirs.push(od.to_string());
    }
    for dir in raw_dirs {
        if seen.insert(normalize_for_compare(&dir)) {
            argv.push("--add-dir".to_string());
            argv.push(dir);
        }
    }
    let mut out_env = HashMap::new();
    for src in [
        agy_cfg.get("env"),
        task.get("settings").and_then(|s| s.get("env")),
    ] {
        if let Some(map) = src.and_then(Value::as_object) {
            for (k, v) in map {
                if let Some(s) = v.as_str() {
                    out_env.insert(k.clone(), s.to_string());
                }
            }
        }
    }
    Ok(Invocation {
        argv,
        env: out_env,
        runner: "antigravity".to_string(),
        parser: "antigravity".to_string(),
    })
}
