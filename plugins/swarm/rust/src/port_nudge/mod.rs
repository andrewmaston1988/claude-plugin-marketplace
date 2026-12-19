pub mod parse;

pub use parse::{named_swarm_branches, port_re, porting_tree, read_touched, record_touched};

use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::config::{self, prune_nudge_enabled, runs_key_for, worktree_branch_prefix};
use crate::discover::{discovered_lanes, lane_key};
use crate::fsx;
use crate::git::{is_ancestor, real_repo_toplevel, rev_parse_commit, symbolic_head};
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::markers::{has_run_marker, parse_iso_ms, write_run_marker};
use crate::port_complete::port_in_progress;
use crate::prune::landed::{absorbed, default_branch_name};
use crate::prune::plan::{
    BuiltRun, PlanRow, blockers, checkout_base, is_held_back, plan, run_for_prune,
};
use crate::prune::taken::{TakenRecord, append_taken, read_taken, refresh_taken, taken_key};
use crate::prune_nudge::{in_leaf_or_autonomous, project_runs_holding_worktrees};
use crate::runlog::{read_roots, run_liveness};
use crate::tree_records::list_tree_records;
use crate::wsl_record::read_wsl_record;

const RECORD_LANE_CAP: usize = 12;
const RECORD_MIN_BUDGET_MS: u64 = 10_000;

pub fn write_port_marker(dir: &Path, session_id: &str) {
    write_run_marker(dir, "port-nudged", session_id);
}

fn already_port_nudged(dir: &Path, session_id: &str) -> bool {
    has_run_marker(dir, "port-nudged", session_id)
}

fn foreign_touched_runs(home: &Path, toplevel: &str, touched: &[String], heartbeat_ms: i64) -> Vec<PathBuf> {
    if toplevel.is_empty() || touched.is_empty() {
        return Vec::new();
    }
    let enc = runs_key_for(toplevel);
    let mut out = Vec::new();
    for root in read_roots(home) {
        let Ok(entries) = fs::read_dir(root.join(&enc)) else {
            continue;
        };
        for entry in entries.flatten() {
            let dir = entry.path();
            if !run_liveness(&dir, heartbeat_ms).is_ended() {
                continue;
            }
            if list_tree_records(&dir)
                .iter()
                .any(|rec| rec.branch.as_deref().is_some_and(|b| touched.iter().any(|t| t == b)))
            {
                out.push(dir);
            }
        }
    }
    out
}

fn run_finished_at(dir: &Path) -> i64 {
    if let Some(s) = fsx::read_json(&dir.join("summary.json")) {
        if let Some(ms) = s.get("finished").and_then(Value::as_str).and_then(parse_iso_ms) {
            return ms;
        }
    }
    fsx::mtime_ms(dir).unwrap_or(0)
}

fn wsl_run_admissible(rows: &[PlanRow], touched: &[String]) -> bool {
    let blocked = blockers(rows);
    if blocked.is_empty() {
        return false;
    }
    if !blocked
        .iter()
        .all(|r| r.unlanded.is_none() && (r.dirty == Some(0) || r.dirty.is_none()) && !is_held_back(r))
    {
        return false;
    }
    rows.iter()
        .any(|r| r.branch.as_deref().is_some_and(|b| touched.iter().any(|t| t == b)))
}

fn recorded_wsl_rows(dir: &Path, built: &BuiltRun, existing: &[PlanRow]) -> Vec<PlanRow> {
    let mut seen: HashSet<String> = existing
        .iter()
        .filter_map(|r| Some(lane_key(r.repo.as_deref()?, r.branch.as_deref()?)))
        .collect();
    let mut rows = Vec::new();
    let mut add = |rec: &crate::tree_records::TreeRecord| {
        let (Some(b), Some(r)) = (rec.branch.as_deref(), rec.repo.as_deref()) else {
            return;
        };
        if !rec.path.is_empty() && Path::new(&rec.path).exists() {
            return;
        }
        if !seen.insert(lane_key(r, b)) {
            return;
        }
        rows.push(PlanRow {
            path: None,
            branch: Some(b.to_string()),
            repo: Some(r.to_string()),
            bytes: None,
            unlanded: None,
            dirty: None,
            missing: false,
            unlinked: false,
            entries: None,
            taken: None,
        });
    };
    for wt in &built.worktrees_kept {
        add(wt);
    }
    for rec in list_tree_records(dir) {
        add(&rec);
    }
    rows
}

pub fn is_port_payload(payload: &Value, ctx: &Ctx) -> bool {
    let event = input::str_field(payload, "hook_event_name").unwrap_or("");
    if event != "PostToolUse" && event != "PostToolUseFailure" {
        return false;
    }
    let tool = input::str_field(payload, "tool_name").unwrap_or("");
    if tool != "Bash" && tool != "PowerShell" {
        return false;
    }
    if input::session_id(payload).is_empty() {
        return false;
    }
    !in_leaf_or_autonomous(ctx)
}

struct PortedRun {
    dir: PathBuf,
    reason: String,
}

fn format_port_reason(
    cli: &Path,
    dir: &Path,
    rows: &[PlanRow],
    base: &str,
    branch: &str,
    porting_tree: &Path,
    summary: Option<&Value>,
    wsl: bool,
    named_count: usize,
) -> String {
    let name = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let n = rows.len();
    let unfinished = summary
        .and_then(|s| s.get("tasks"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|t| t.get("state").and_then(Value::as_str) != Some("ok"))
                .count()
        })
        .unwrap_or(0);
    let resume = if unfinished > 0 {
        let s = if unfinished == 1 { "" } else { "s" };
        format!(" ({unfinished} task{s} did not finish ok — pruning ends their resume)")
    } else {
        String::new()
    };
    let prune = format!(
        "`cd \"{}\" && node {} prune {}`",
        porting_tree.display(),
        cli.display(),
        dir.display()
    );
    let short_base = &base[..base.len().min(7)];
    let at = format!("`{branch}`@`{short_base}`");
    if wsl {
        let es = if named_count == 1 { "" } else { "es" };
        let verb = if named_count == 1 { "was" } else { "were" };
        format!(
            "swarm run `{name}` may be ported — its {named_count} branch{es} {verb} named by this session in a command; prune cannot prove a WSL lane from Windows. Confirm each lane landed in {at}, then prune with: {prune}{resume}"
        )
    } else {
        let es = if n == 1 { "" } else { "es" };
        format!(
            "swarm run `{name}` is ported — all {n} branch{es} landed in {at}, trees clean. Prune it now, while git can still prove it: {prune}{resume}"
        )
    }
}

pub fn run_port_nudge(ctx: &Ctx, payload: &Value, cfg: &Value, budget_ms: u64) -> Option<(Value, Vec<PathBuf>, String)> {
    if !is_port_payload(payload, ctx) || !prune_nudge_enabled(Some(cfg)) {
        return None;
    }
    let session_id = input::session_id(payload);
    let command = payload
        .get("tool_input")
        .and_then(|ti| ti.get("command"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let prefix = worktree_branch_prefix(Some(cfg));
    let heartbeat_ms = config::heartbeat_ms(cfg);
    let home = ctx.state_dir();
    let extra_legacy = ctx.env_var("SWARM_LEGACY_TREE_ROOTS");

    let named = named_swarm_branches(command, prefix);
    if !named.is_empty() {
        record_touched(home, &session_id, &named);
    }
    if !port_re(command) {
        return None;
    }

    let default_cwd = ctx.cwd();
    let cwd = input::str_field(payload, "cwd")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or(default_cwd);
    let tree = porting_tree(command, &cwd);
    let toplevel = real_repo_toplevel(&tree)?;
    let base = checkout_base(&tree, &[toplevel.clone()], prefix)?;
    let head_ref = symbolic_head(&tree)?;
    let branch = head_ref.strip_prefix("refs/heads/").unwrap_or(&head_ref).to_string();

    let started = Instant::now();
    let total_deadline = started + Duration::from_millis(budget_ms);
    let record_deadline = started + Duration::from_millis(budget_ms.saturating_sub(RECORD_MIN_BUDGET_MS));

    let touched = read_touched(home, &session_id);
    let mine = project_runs_holding_worktrees(home, &toplevel, &session_id, false, heartbeat_ms, Some(cfg), extra_legacy);
    let mut dir_set = HashSet::new();
    let mut dirs: Vec<PathBuf> = Vec::new();
    for r in mine.mine {
        if dir_set.insert(r.dir.clone()) {
            dirs.push(r.dir);
        }
    }
    for d in foreign_touched_runs(home, &toplevel, &touched, heartbeat_ms) {
        if dir_set.insert(d.clone()) {
            dirs.push(d);
        }
    }
    dirs.sort_by(|a, b| run_finished_at(b).cmp(&run_finished_at(a)));

    let mut taken = read_taken(home, &toplevel);
    let mut built_cache: HashMap<PathBuf, Result<BuiltRun, String>> = HashMap::new();
    let mut get_built = |d: &Path| -> Result<BuiltRun, String> {
        if let Some(res) = built_cache.get(d) {
            return res.clone();
        }
        let res = run_for_prune(d, Some(cfg), home, extra_legacy);
        built_cache.insert(d.to_path_buf(), res.clone());
        res
    };

    if default_branch_name(&tree).as_deref() != Some(branch.as_str()) && !port_in_progress(&tree) {
        refresh_taken(home, &toplevel, &branch, &base, &mut taken, record_deadline);
        let mut left = RECORD_LANE_CAP;
        'outer: for dir in &dirs {
            if Instant::now() >= record_deadline || left == 0 {
                break;
            }
            let Ok(built) = get_built(dir) else {
                continue;
            };
            let run_name = dir.file_name().and_then(|s| s.to_str()).unwrap_or("");
            for lane in discovered_lanes(&built.results_dir, &built.repos, &built.worktrees_kept, Some(cfg), home, extra_legacy) {
                let (Some(b), Some(r)) = (lane.branch.as_deref(), lane.repo.as_deref()) else {
                    continue;
                };
                let key = taken_key(run_name, r, b);
                if taken.contains_key(&key) {
                    continue;
                }
                if left == 0 || Instant::now() >= record_deadline {
                    break 'outer;
                }
                let repo_p = Path::new(r);
                let Some(lane_tip) = rev_parse_commit(repo_p, b) else {
                    continue;
                };
                left -= 1;
                let proven = match is_ancestor(repo_p, b, &base) {
                    Some(true) => true,
                    Some(false) => {
                        Instant::now() < record_deadline
                            && absorbed(&base, b, repo_p).unwrap_or(false)
                    }
                    None => false,
                };
                if !proven {
                    continue;
                }
                let rec = TakenRecord {
                    run: run_name.to_string(),
                    branch: b.to_string(),
                    lane_tip,
                    repo: r.to_string(),
                    into: branch.clone(),
                    port_commit: base.clone(),
                    into_tip: base.clone(),
                    at: None,
                };
                append_taken(home, &toplevel, std::slice::from_ref(&rec));
                taken.insert(key, rec);
            }
        }
    }

    let mut ported: Vec<PortedRun> = Vec::new();
    let cli = ctx.engine_path();
    for dir in &dirs {
        if already_port_nudged(dir, &session_id) {
            continue;
        }
        if Instant::now() > total_deadline {
            break;
        }
        let Ok(built) = get_built(dir) else {
            continue;
        };
        let wsl_dir = read_wsl_record(dir).ok().flatten().is_some();
        let planned = plan(
            &built,
            Some(cfg),
            home,
            extra_legacy,
            std::slice::from_ref(&base),
            false,
            !wsl_dir,
            total_deadline,
            &taken,
        );
        if planned.stopped {
            continue;
        }
        let mut rows = planned.rows;
        if wsl_dir {
            let extra = recorded_wsl_rows(dir, &built, &rows);
            rows.extend(extra);
        }
        if rows.is_empty() {
            continue;
        }
        let is_blocked = !blockers(&rows).is_empty();
        let wsl = is_blocked && wsl_dir && wsl_run_admissible(&rows, &touched);
        if is_blocked && !wsl {
            continue;
        }
        let named_count = rows
            .iter()
            .filter(|r| r.branch.as_deref().is_some_and(|b| touched.iter().any(|t| t == b)))
            .count();
        let reason = format_port_reason(
            &cli,
            dir,
            &rows,
            &base,
            &branch,
            &tree,
            built.summary.as_ref(),
            wsl,
            named_count,
        );
        ported.push(PortedRun {
            dir: dir.clone(),
            reason,
        });
    }

    if ported.is_empty() {
        return None;
    }
    let event = input::str_field(payload, "hook_event_name").unwrap_or("PostToolUse");
    let additional_context = ported
        .iter()
        .map(|p| p.reason.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let dirs_to_mark = ported.into_iter().map(|p| p.dir).collect();
    let out = json!({
        "hookSpecificOutput": {
            "hookEventName": event,
            "additionalContext": additional_context
        }
    });
    Some((out, dirs_to_mark, session_id))
}
