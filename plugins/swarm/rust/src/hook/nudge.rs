use serde_json::{Value, json};

use crate::hook::ctx::Ctx;
use crate::hook::input::is_codex_payload;

fn uses_stop(payload: &Value, ctx: &Ctx) -> bool {
    is_codex_payload(payload)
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
