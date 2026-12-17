use serde_json::{Value, json};

use crate::fsx;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};
use crate::markers::{NUDGE_CAP, record_firing, under_cap};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Strength {
    Block,
    Nudge,
}

pub fn decide_pretool_nudge<F>(
    config: Option<&Value>,
    seen: Option<&Value>,
    session_id: &str,
    correlation_id: Option<&str>,
    flag_key: &str,
    skip: F,
) -> Option<Strength>
where
    F: FnOnce() -> bool,
{
    if correlation_id.is_some_and(|s| !s.is_empty()) {
        return None;
    }
    if config
        .and_then(|c| c.get("swarm"))
        .and_then(|s| s.get(flag_key))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return None;
    }
    if skip() {
        return None;
    }
    if config
        .and_then(|c| c.get("swarm"))
        .and_then(|s| s.get("always"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return Some(Strength::Block);
    }
    if session_id.is_empty() {
        return None;
    }
    under_cap(seen, session_id, NUDGE_CAP).then_some(Strength::Nudge)
}

pub fn run_pretool_nudge<S, R>(
    ctx: &Ctx,
    stdin_opt: Option<&str>,
    flag_key: &str,
    seen_file: &str,
    skip: S,
    reason: R,
) -> Outcome
where
    S: FnOnce(&Value, Option<&Value>) -> bool,
    R: FnOnce(&Value, Strength) -> String,
{
    let Some(payload) = input::read_json_payload(stdin_opt) else {
        return Outcome::silent();
    };
    let session_id = input::session_id(&payload);
    let config = fsx::read_json(&ctx.config_path());
    let seen_path = ctx.state_dir().join(seen_file);
    let seen = fsx::read_json(&seen_path);
    let Some(strength) = decide_pretool_nudge(
        config.as_ref(),
        seen.as_ref(),
        &session_id,
        ctx.env_var("CORRELATION_ID"),
        flag_key,
        || skip(&payload, config.as_ref()),
    ) else {
        return Outcome::silent();
    };
    if strength == Strength::Nudge {
        record_firing(&seen_path, &session_id);
    }
    Outcome::json_line(&claude_deny(&reason(&payload, strength)), 0)
}

fn uses_stop(payload: &Value, ctx: &Ctx) -> bool {
    input::is_codex_payload(payload)
        || ctx
            .env_var("CLAUDE_CODE_ENTRYPOINT")
            .is_some_and(|ep| ep.starts_with("sdk"))
}

pub fn nudge_event_for(payload: &Value, ctx: &Ctx) -> &'static str {
    if uses_stop(payload, ctx) {
        "Stop"
    } else {
        "UserPromptSubmit"
    }
}

/// Shared prelude for Stop / UserPromptSubmit nudge hooks (prune-nudge, grade-nudge).
pub fn parse_nudge_event(ctx: &Ctx, stdin_opt: Option<&str>) -> Option<(Value, String)> {
    let payload = input::read_json_payload(stdin_opt)?;
    if input::str_field(&payload, "hook_event_name") != Some(nudge_event_for(&payload, ctx)) {
        return None;
    }
    if input::bool_field(&payload, "stop_hook_active") {
        return None;
    }
    let session_id = input::session_id(&payload);
    if session_id.is_empty() {
        return None;
    }
    Some((payload, session_id))
}

pub fn nudge_output(payload: &Value, ctx: &Ctx, reason: &str) -> Value {
    if uses_stop(payload, ctx) {
        json!({ "decision": "block", "reason": reason })
    } else {
        json!({
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": reason
            }
        })
    }
}
