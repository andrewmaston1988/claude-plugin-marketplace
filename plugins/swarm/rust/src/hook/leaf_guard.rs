use serde_json::Value;
use std::path::Path;
use std::time::Duration;

use crate::command::bang_alias;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};
use crate::process::{ShellOutput, run_shell};

const ALIAS_DENIAL: &str = "swarm leaf guard: a git `!` alias leaks GIT_DIR/GIT_WORK_TREE into everything it runs -- run the command directly instead of through an alias";

pub fn bang_alias_denial(payload: Option<&Value>) -> Option<Value> {
    let cmd = payload?
        .get("tool_input")?
        .get("command")?
        .as_str()?;
    bang_alias(cmd).then(|| claude_deny(ALIAS_DENIAL))
}

pub fn decide<F>(ctx: &Ctx, payload: Option<&Value>, cwd: &Path, run: F) -> Option<Value>
where
    F: FnOnce(&str, &str, &Path) -> ShellOutput,
{
    if ctx.env_var("SWARM_LEAF") != Some("1") {
        return None;
    }
    if let Some(built_in) = bang_alias_denial(payload) {
        return Some(built_in);
    }
    let command = ctx.env_var("SWARM_LEAF_GUARD").filter(|s| !s.is_empty())?;
    let Some(obj) = payload.filter(|v| v.is_object()) else {
        return Some(claude_deny(&format!(
            "leaf guard \"{command}\" denied: could not parse the tool call payload (fail-closed)"
        )));
    };
    let input_json = obj.to_string();
    let res = run(command, &input_json, cwd);
    if let Some(err) = res.error {
        return Some(claude_deny(&format!(
            "leaf guard \"{command}\" failed to run: {err}"
        )));
    }
    if res.status == Some(0) {
        return None;
    }
    let stderr = res.stderr.trim();
    if res.status == Some(2) {
        let msg = if stderr.is_empty() {
            format!("leaf guard \"{command}\" denied the call (exit 2, no message)")
        } else {
            stderr.to_string()
        };
        return Some(claude_deny(&msg));
    }
    let status_text = res
        .status
        .map(|s| s.to_string())
        .unwrap_or_else(|| "null".to_string());
    let detail = if stderr.is_empty() {
        "(no stderr)"
    } else {
        stderr
    };
    Some(claude_deny(&format!(
        "leaf guard \"{command}\" exited {status_text}: {detail}"
    )))
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    if ctx.env_var("SWARM_LEAF") != Some("1") {
        return Outcome::silent();
    }
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let payload = input::parse_json(&raw);
    let cwd = ctx.cwd();
    let out = decide(ctx, payload.as_ref(), &cwd, |cmd, inp, dir| {
        run_shell(cmd, inp, dir, Duration::from_secs(5))
    });
    match out {
        Some(val) => Outcome::json_bare(&val, 0),
        None => Outcome::silent(),
    }
}

pub fn crash_outcome(err: &str) -> Outcome {
    Outcome::json_bare(&claude_deny(&format!("leaf guard hook crashed: {err}")), 0)
}
