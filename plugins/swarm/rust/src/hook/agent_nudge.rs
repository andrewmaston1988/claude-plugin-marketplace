use serde_json::Value;

use crate::fsx;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};
use crate::markers::{NUDGE_CAP, record_firing, under_cap};

const MODELS: &str = r#"`model: "fable"` | `"haiku"` | `"sonnet"` | `"opus"`"#;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Strength {
    Block,
    Nudge,
}

fn decide_nudge(
    config: Option<&Value>,
    seen: Option<&Value>,
    session_id: &str,
    tool_input: Option<&Value>,
    correlation_id: Option<&str>,
) -> Option<Strength> {
    if correlation_id.is_some_and(|s| !s.is_empty()) {
        return None;
    }
    if config
        .and_then(|c| c.get("swarm"))
        .and_then(|s| s.get("agentNudge"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return None;
    }
    if tool_input
        .and_then(|ti| ti.get("model"))
        .and_then(Value::as_str)
        .is_some_and(|m| !m.trim().is_empty())
    {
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

fn nudge_reason(tool_input: Option<&Value>, strength: Strength) -> String {
    let subagent_type = tool_input
        .and_then(|ti| ti.get("subagent_type"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("general-purpose");
    let head = format!(
        "Swarm gate: this Agent call has no `model`, so the leaf inherits THIS session's model. \
Pick one deliberately — a bounded {subagent_type} leaf sweeping filenames or looking one thing up runs \
the same on fable or haiku as on opus, at a fraction of the cost.\n\n\
Fix: add `model` to the call — {MODELS}.\n\n"
    );
    match strength {
        Strength::Block => format!(
            "{head}Standing mode (swarm.always) is ON, so this is a hard block, not a speed bump — an unpinned \
Agent call will not pass. Re-send with `model` pinned if one Claude leaf is genuinely the \
right shape; otherwise this is a swarm manifest — invoke the **swarm** skill.\n\n\
(Disable this gate entirely with `swarm.agentNudge: false` in ~/.swarm/config.json.)"
        ),
        Strength::Nudge => format!(
            "{head}While you are there, check the shape: is one Claude leaf actually right? 3+ independent \
bounded leaves, alternative models, or work that should run outside this session is a swarm \
manifest — invoke the **swarm** skill. `Agent` is for a single execution that must run on \
Claude.\n\n\
Re-send with `model` pinned and this passes. Fires at most {NUDGE_CAP}x per session."
        ),
    }
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let Some(payload) = input::parse_json(&raw) else {
        return Outcome::silent();
    };
    let session_id = input::session_id(&payload);
    let tool_input = payload.get("tool_input");
    let config = fsx::read_json(&ctx.config_path());
    let seen_path = ctx.state_dir().join(".agent-nudge-seen.json");
    let seen = fsx::read_json(&seen_path);
    let Some(strength) = decide_nudge(
        config.as_ref(),
        seen.as_ref(),
        &session_id,
        tool_input,
        ctx.env_var("CORRELATION_ID"),
    ) else {
        return Outcome::silent();
    };
    if strength == Strength::Nudge {
        record_firing(&seen_path, &session_id);
    }
    Outcome::json_line(&claude_deny(&nudge_reason(tool_input, strength)), 0)
}
