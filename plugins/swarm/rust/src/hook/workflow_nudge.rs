use serde_json::Value;
use std::collections::HashSet;

use crate::hook::ctx::Ctx;
use crate::hook::nudge::{Strength, run_pretool_nudge};
use crate::hook::output::Outcome;
use crate::markers::NUDGE_CAP;
use crate::providers::{allowed_roots_for, provider_config, provider_ids};

const CONSIDER: &str = "consider a swarm manifest instead of Workflow for this fan-out. Swarm runs the \
leaves on the configured providers, in the background, digest-compressed. Invoke the **swarm** \
skill. Provider runners and tool limits are explicit, so inspect the manifest when a leaf needs \
session-connected MCP tools (interactive auth), schema-validated returns wired into \
deterministic script logic, or this session's in-context state.";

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

fn nudge_reason(_payload: &Value, strength: Strength) -> String {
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
    run_pretool_nudge(
        ctx,
        stdin_opt,
        "workflowNudge",
        ".workflow-nudge-seen.json",
        |_payload, cfg| allowed_roots(cfg).is_empty(),
        nudge_reason,
    )
}
