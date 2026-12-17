use serde_json::Value;
use std::path::Path;

use crate::config;
use crate::git::real_repo_toplevel;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::nudge::{nudge_output, parse_nudge_event};
use crate::hook::output::Outcome;
use crate::prune_nudge::{
    decide_prune_nudge, in_leaf_or_autonomous, project_runs_holding_worktrees, write_prune_marker,
};

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let Some((payload, session_id)) = parse_nudge_event(ctx, stdin_opt) else {
        return Outcome::silent();
    };
    if in_leaf_or_autonomous(ctx) {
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
    let runs = project_runs_holding_worktrees(
        ctx.state_dir(),
        &toplevel,
        &session_id,
        true,
        config::heartbeat_ms(&cfg),
        Some(&cfg),
        ctx.env_var("SWARM_LEGACY_TREE_ROOTS"),
    );
    let Some(reason) = decide_prune_nudge(&runs, ctx, Some(&cfg)) else {
        return Outcome::silent();
    };
    let dirs: Vec<_> = runs.mine.into_iter().map(|r| r.dir).collect();
    Outcome::json_line(&nudge_output(&payload, ctx, &reason), 0).with_after_write(move || {
        for dir in dirs {
            write_prune_marker(&dir, &session_id);
        }
    })
}
