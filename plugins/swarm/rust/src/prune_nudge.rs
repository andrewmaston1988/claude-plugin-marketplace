use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::discover::held_trees;
use crate::hook::ctx::Ctx;
use crate::paths;
use crate::results::kept_worktrees_on_disk;
use crate::roots::normalize_for_compare;
use crate::runlog::{last_run_start_event, read_roots, run_liveness};

const PRUNE_MARKER: &str = "prune-nudged";

pub struct HeldRun {
    pub dir: PathBuf,
    pub kept: usize,
}

pub struct ProjectRuns {
    pub mine: Vec<HeldRun>,
    pub others: usize,
}

pub fn runs_key_for(toplevel: &str) -> String {
    toplevel
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':') { '-' } else { c })
        .collect()
}

pub fn in_leaf_or_autonomous(ctx: &Ctx) -> bool {
    ctx.env_var("SWARM_LEAF") == Some("1")
        || ctx.env_var("CORRELATION_ID").is_some_and(|s| !s.is_empty())
}

pub fn write_prune_marker(dir: &Path, session_id: &str) {
    let _ = fs::write(dir.join(PRUNE_MARKER), session_id);
}

fn already_nudged(dir: &Path, session_id: &str) -> bool {
    fs::read_to_string(dir.join(PRUNE_MARKER))
        .ok()
        .is_some_and(|s| s == session_id)
}

fn held_tree_count(
    dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    heartbeat_ms: i64,
    extra_legacy_env: Option<&str>,
) -> usize {
    let live = run_liveness(dir, heartbeat_ms);
    if live.finished_ms.is_none() && live.stopped_ms.is_none() {
        return 0;
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut count = 0;
    for wt in kept_worktrees_on_disk(dir, heartbeat_ms) {
        let abs = paths::clean(
            std::path::absolute(Path::new(&wt.path)).unwrap_or_else(|_| PathBuf::from(&wt.path)),
        );
        seen.insert(normalize_for_compare(&abs.to_string_lossy()));
        count += 1;
    }
    for t in held_trees(dir, cfg, home, extra_legacy_env) {
        if seen.insert(normalize_for_compare(&t.path)) {
            count += 1;
        }
    }
    count
}

pub fn project_runs_holding_worktrees(
    home: &Path,
    toplevel: &str,
    session_id: &str,
    skip_nudged: bool,
    heartbeat_ms: i64,
    cfg: Option<&Value>,
    extra_legacy_env: Option<&str>,
) -> ProjectRuns {
    let mut out = ProjectRuns {
        mine: Vec::new(),
        others: 0,
    };
    let project = runs_key_for(toplevel);
    for root in read_roots(home) {
        let Ok(entries) = fs::read_dir(root.join(&project)) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            let kept = held_tree_count(&dir, cfg, home, heartbeat_ms, extra_legacy_env);
            if kept == 0 {
                continue;
            }
            if skip_nudged && !session_id.is_empty() && already_nudged(&dir, session_id) {
                continue;
            }
            let Ok(text) = fs::read_to_string(dir.join("run.log")) else {
                continue;
            };
            let launcher = last_run_start_event(&text)
                .and_then(|e| e.get("launcher").and_then(Value::as_str).map(str::to_string));
            match launcher {
                Some(ref l) if !session_id.is_empty() && l == session_id => {
                    out.mine.push(HeldRun { dir, kept });
                }
                Some(ref l) if !l.is_empty() => out.others += kept,
                _ => {}
            }
        }
    }
    out
}

pub fn prune_reason(cli: &Path, worktrees: usize, others: usize) -> String {
    let mine = format!(
        "{worktrees} worktree{} from runs in this session",
        if worktrees == 1 { "" } else { "s" }
    );
    let and_others = if others > 0 {
        format!(" (and {others} other{})", if others == 1 { "" } else { "s" })
    } else {
        String::new()
    };
    format!(
        "{mine}{and_others} — run `node {} status --mine`, take what you still need, then prune each run once its work has landed or been taken — do not ask the operator.",
        cli.display()
    )
}

pub fn decide_prune_nudge(
    runs: &ProjectRuns,
    ctx: &Ctx,
    config: Option<&Value>,
) -> Option<String> {
    if in_leaf_or_autonomous(ctx)
        || config
            .and_then(|c| c.get("swarm"))
            .and_then(|s| s.get("pruneNudge"))
            .and_then(Value::as_bool)
            == Some(false)
    {
        return None;
    }
    if runs.mine.is_empty() {
        return None;
    }
    let worktrees: usize = runs.mine.iter().map(|r| r.kept).sum();
    Some(prune_reason(&ctx.engine_path(), worktrees, runs.others))
}
