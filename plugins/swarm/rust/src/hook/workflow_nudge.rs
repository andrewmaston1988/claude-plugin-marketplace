use serde_json::Value;
use std::collections::HashSet;

use crate::fsx;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};
use crate::markers::{NUDGE_CAP, record_firing, under_cap};
use crate::providers::{allowed_roots_for, provider_config, provider_ids};

const CONSIDER: &str = "consider a swarm manifest instead of Workflow for this fan-out. Swarm runs the \
leaves on the configured providers, in the background, digest-compressed. Invoke the **swarm** \
skill. Provider runners and tool limits are explicit, so inspect the manifest when a leaf needs \
session-connected MCP tools (interactive auth), schema-validated returns wired into \
deterministic script logic, or this session's in-context state.";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Strength {
    Block,
    Nudge,
}

fn allowed_roots(config: Option<&Value>) -> Vec<String> {
    let Some(cfg) = config else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in provider_ids(cfg) {
        if provider_config(cfg, &id)
            .get("enabled")
            .and_then(Value::as_bool)
            == Some(false)
        {
            continue;
        }
        if let Some(roots) = allowed_roots_for(cfg, &id).roots {
            for r in roots {
                if seen.insert(r.clone()) {
                    out.push(r);
                }
            }
        }
    }
    if let Some(arr) = cfg
        .get("provider")
        .and_then(|p| p.get("allowedRoots"))
        .and_then(Value::as_array)
    {
        for r in arr.iter().filter_map(Value::as_str) {
            if seen.insert(r.to_string()) {
                out.push(r.to_string());
            }
        }
    }
    out
}

fn decide_nudge(
    config: Option<&Value>,
    seen: Option<&Value>,
    session_id: &str,
    correlation_id: Option<&str>,
) -> Option<Strength> {
    if correlation_id.is_some_and(|s| !s.is_empty()) {
        return None;
    }
    if config
        .and_then(|c| c.get("swarm"))
        .and_then(|s| s.get("workflowNudge"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return None;
    }
    if allowed_roots(config).is_empty() {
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

fn nudge_reason(strength: Strength) -> String {
    match strength {
        Strength::Block => format!(
            "Swarm gate: standing mode (swarm.always) is ON, so this is a hard block, not a speed \
bump — calling Workflow again will not pass. Swarm is pre-authorised: {CONSIDER} \
If Workflow is genuinely the only tool that can do this, disable the gate with \
`swarm.workflowNudge: false` in ~/.swarm/config.json."
        ),
        Strength::Nudge => format!(
            "Swarm nudge (fires at most {NUDGE_CAP}x per session): alternative models are armed on \
this machine — {CONSIDER} If Workflow is the right tool anyway, simply call it again — this \
passes on the retry."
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
    let config = fsx::read_json(&ctx.config_path());
    let seen_path = ctx.state_dir().join(".workflow-nudge-seen.json");
    let seen = fsx::read_json(&seen_path);
    let Some(strength) = decide_nudge(
        config.as_ref(),
        seen.as_ref(),
        &session_id,
        ctx.env_var("CORRELATION_ID"),
    ) else {
        return Outcome::silent();
    };
    if strength == Strength::Nudge {
        record_firing(&seen_path, &session_id);
    }
    Outcome::json_line(&claude_deny(&nudge_reason(strength)), 0)
}
