use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;

use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::leaf_guard;
use crate::hook::output::{Outcome, cursor_allow, cursor_deny};
use crate::process::run_shell;

fn to_cursor_outcome(decision: Option<&Value>) -> Outcome {
    let hso = decision.and_then(|d| d.get("hookSpecificOutput"));
    if hso
        .and_then(|h| h.get("permissionDecision"))
        .and_then(Value::as_str)
        != Some("deny")
    {
        return cursor_allow();
    }
    let reason = hso
        .and_then(|h| h.get("permissionDecisionReason"))
        .and_then(Value::as_str)
        .unwrap_or("denied by the swarm leaf guard");
    cursor_deny(reason)
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let cursor = input::parse_json(&raw);
    let payload = cursor.as_ref().and_then(input::translate_cursor);
    let leaf_ctx = ctx.with_env("SWARM_LEAF", "1");
    let cwd = cursor
        .as_ref()
        .and_then(|c| c.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| ctx.cwd());
    let decision = leaf_guard::decide(&leaf_ctx, payload.as_ref(), &cwd, |cmd, inp, dir| {
        run_shell(cmd, inp, dir, Duration::from_secs(5))
    });
    to_cursor_outcome(decision.as_ref())
}

pub fn crash_outcome(err: &str) -> Outcome {
    cursor_deny(&format!("swarm cursor hook crashed: {err}"))
}
