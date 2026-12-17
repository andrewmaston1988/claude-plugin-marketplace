use serde_json::Value;

use crate::hook::ctx::Ctx;
use crate::hook::nudge::{Strength, run_pretool_nudge};
use crate::hook::output::Outcome;
use crate::markers::NUDGE_CAP;

const MODELS: &str = r#"`model: "fable"` | `"haiku"` | `"sonnet"` | `"opus"`"#;

fn has_model(payload: &Value) -> bool {
    payload
        .get("tool_input")
        .and_then(|ti| ti.get("model"))
        .and_then(Value::as_str)
        .is_some_and(|m| !m.trim().is_empty())
}

fn nudge_reason(payload: &Value, strength: Strength) -> String {
    let subagent_type = payload
        .get("tool_input")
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
    run_pretool_nudge(
        ctx,
        stdin_opt,
        "agentNudge",
        ".agent-nudge-seen.json",
        |payload, _cfg| has_model(payload),
        nudge_reason,
    )
}
