use serde_json::Value;

use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};

const REASON: &str = "This is a headless swarm leaf: a backgrounded command dies with the \
session — the completion notification you are waiting for will never \
arrive, and yielding the turn ENDS your session with the work lost. \
Re-run this exact command in the FOREGROUND with an adequate timeout \
(up to 600000 ms) and wait for it.";

pub fn decide(ctx: &Ctx, payload: Option<&Value>) -> Option<Value> {
    if ctx.env_var("SWARM_LEAF") != Some("1") {
        return None;
    }
    let p = payload?;
    if p.get("tool_name").and_then(Value::as_str) != Some("Bash") {
        return None;
    }
    if p.get("tool_input")
        .and_then(|ti| ti.get("run_in_background"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return None;
    }
    Some(claude_deny(REASON))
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
    match decide(ctx, payload.as_ref()) {
        Some(val) => Outcome::json_bare(&val, 0),
        None => Outcome::silent(),
    }
}
