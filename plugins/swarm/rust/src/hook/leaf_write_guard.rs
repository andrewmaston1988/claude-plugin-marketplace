use regex::Regex;
use serde_json::Value;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};
use crate::roots::is_under_root;

pub fn real_resolve(p: &Path) -> PathBuf {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let mut current = abs.clone();
    let mut tail: Vec<OsString> = Vec::new();
    loop {
        if let Ok(real) = fs::canonicalize(&current) {
            let mut out = strip_win_prefix(real);
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        let Some(parent) = current.parent() else {
            return strip_win_prefix(abs);
        };
        if parent == current {
            return strip_win_prefix(abs);
        }
        if let Some(name) = current.file_name() {
            tail.push(name.to_os_string());
        }
        current = parent.to_path_buf();
    }
}

fn strip_win_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(s) = path.to_str() {
            if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
                return PathBuf::from(format!(r"\\{unc}"));
            }
            if let Some(rest) = s.strip_prefix(r"\\?\") {
                return PathBuf::from(rest);
            }
        }
    }
    path
}

fn attempted_paths(payload: &Value) -> Vec<String> {
    static PATCH_RE: OnceLock<Regex> = OnceLock::new();
    let Some(input) = payload.get("tool_input").and_then(Value::as_object) else {
        return Vec::new();
    };
    if payload.get("tool_name").and_then(Value::as_str) == Some("apply_patch") {
        let Some(cmd) = input.get("command").and_then(Value::as_str) else {
            return Vec::new();
        };
        let Some(cwd) = payload.get("cwd").and_then(Value::as_str) else {
            return Vec::new();
        };
        let re = PATCH_RE.get_or_init(|| {
            Regex::new(r"(?m)^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$").unwrap()
        });
        return re
            .captures_iter(cmd)
            .map(|c| {
                let rel = c[1].trim();
                let joined = Path::new(cwd).join(rel);
                std::path::absolute(&joined)
                    .unwrap_or(joined)
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
    }
    let p = input
        .get("file_path")
        .and_then(Value::as_str)
        .or_else(|| input.get("notebook_path").and_then(Value::as_str));
    match p {
        Some(s) if !s.is_empty() => vec![s.to_string()],
        _ => Vec::new(),
    }
}

fn roots_from(args: &[OsString], ctx: &Ctx) -> Vec<String> {
    if !args.is_empty() {
        return args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
    }
    let Some(raw) = ctx.env_var("SWARM_WRITE_GUARD_ROOTS") else {
        return Vec::new();
    };
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    if arr.is_empty() || !arr.iter().all(|v| v.as_str().is_some_and(|s| !s.is_empty())) {
        return Vec::new();
    }
    arr.into_iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect()
}

pub fn run_with_stdin(ctx: &Ctx, args: &[OsString], stdin_opt: Option<&str>) -> Outcome {
    let roots = roots_from(args, ctx);
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    if roots.is_empty() {
        return Outcome::silent();
    }
    let Some(payload) = input::parse_json(&raw) else {
        return Outcome::silent();
    };
    let attempted = attempted_paths(&payload);
    if attempted.is_empty() {
        return Outcome::silent();
    }
    let real_roots: Vec<String> = roots
        .iter()
        .map(|r| real_resolve(Path::new(r)).to_string_lossy().into_owned())
        .collect();
    for p in &attempted {
        let resolved = real_resolve(Path::new(p)).to_string_lossy().into_owned();
        if !real_roots.iter().any(|root| is_under_root(&resolved, root)) {
            let reason = format!("{p} is outside {}", real_roots.join(", "));
            return Outcome::json_bare(&claude_deny(&reason), 0);
        }
    }
    Outcome::silent()
}
