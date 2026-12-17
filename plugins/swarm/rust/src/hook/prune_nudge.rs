use serde_json::Value;
use std::path::Path;

use crate::config;
use crate::git::real_repo_toplevel;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::nudge::{nudge_event_for, nudge_output};
use crate::hook::output::Outcome;
use crate::prune_nudge::{
    decide_prune_nudge, in_leaf_or_autonomous, project_runs_holding_worktrees, write_prune_marker,
};

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let Some(payload) = input::parse_json(&raw) else {
        return Outcome::silent();
    };
    if input::str_field(&payload, "hook_event_name") != Some(nudge_event_for(&payload, ctx)) {
        return Outcome::silent();
    }
    if input::bool_field(&payload, "stop_hook_active") || in_leaf_or_autonomous(ctx) {
        return Outcome::silent();
    }
    let session_id = input::session_id(&payload);
    if session_id.is_empty() {
        return Outcome::silent();
    }
    let Some(cwd) = input::str_field(&payload, "cwd").filter(|s| !s.is_empty()) else {
        return Outcome::silent();
    };
    let Some(toplevel) = real_repo_toplevel(Path::new(cwd)) else {
        return Outcome::silent();
    };
    let Ok(cfg) = config::load(&ctx.plugin_root, ctx.state_dir(), None) else {
        return Outcome::silent();
    };
    if cfg
        .get("swarm")
        .and_then(|s| s.get("pruneNudge"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return Outcome::silent();
    }
    let heartbeat_secs = cfg
        .get("heartbeatSecs")
        .and_then(Value::as_f64)
        .unwrap_or(15.0);
    let heartbeat_ms = ((heartbeat_secs * 1000.0) as i64).max(50);
    let runs = project_runs_holding_worktrees(
        ctx.state_dir(),
        &toplevel,
        &session_id,
        true,
        heartbeat_ms,
        Some(&cfg),
        ctx.env_var("SWARM_LEGACY_TREE_ROOTS"),
    );
    let Some(reason) = decide_prune_nudge(&runs, ctx, Some(&cfg)) else {
        return Outcome::silent();
    };
    for r in &runs.mine {
        write_prune_marker(&r.dir, &session_id);
    }
    Outcome::json_line(&nudge_output(&payload, ctx, &reason), 0)
}
