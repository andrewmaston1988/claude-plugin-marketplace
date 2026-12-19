pub mod check_run;
pub mod commit_gate;
pub mod contract;
pub mod launch;
pub mod reask;
pub mod run_task;
pub mod steps;

use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::task::JoinSet;

use crate::clock;
use crate::config::heartbeat_ms;
use crate::governance::GovernanceIo;
use crate::inline_steps::{InlineKind, inline_kind};
use crate::io::Io;
use crate::leaf_records::read_leaf_records;
use crate::md_to_html::render_run_pages;
use crate::notify::notify_run_complete;
use crate::reap::{ReapOptions, reap_and_log};
use crate::reclaim::run_end_cleanup;
use crate::results::log::{append_run_log, clear_stop, stop_requested, write_heartbeat};
use crate::results::render::format_closing;
use crate::results::store::{
    init_results_dir, read_result, write_manifest_snapshot, write_result, write_summary,
};
use crate::run_bases::capture_bases;
use crate::scheduler::launch::launch_leaf;
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::steps::{eval_when, expand_for_each, run_aggregate, run_compute, run_integrate};
use crate::task_key::{reusable, task_key};

pub struct RunPlanOptions<'a> {
    pub plugin_root: &'a Path,
    pub results_dir: &'a Path,
    pub dispatch_cwd: &'a Path,
    pub force: bool,
    pub redo: &'a [String],
    pub skip_reclaim: bool,
    pub io: &'a Io,
    pub governance_io: &'a GovernanceIo<'a>,
}

#[derive(Debug, Clone)]
pub struct RunPlanSummary {
    pub ok: bool,
    pub stopped: bool,
    pub summary: Value,
    pub closing_text: String,
    pub nothing_reexecuted: bool,
}

fn deps_of(task: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for key in ["after", "dependsOn"] {
        if let Some(arr) = task.get(key).and_then(Value::as_array) {
            for s in arr.iter().filter_map(Value::as_str) {
                if !out.iter().any(|x| x == s) {
                    out.push(s.to_string());
                }
            }
        }
    }
    if let Some(from) = task
        .get("when")
        .and_then(|w| w.get("from"))
        .and_then(Value::as_str)
        && !out.iter().any(|x| x == from)
    {
        out.push(from.to_string());
    }
    out
}

/// Execute a normalized plan graph. Caller MUST hold `engine.lock` before calling and
/// release it ONLY after `run_plan` returns (all closing writes stay fenced under the claim).
pub async fn run_plan(
    plan: &Value,
    cfg: &Value,
    opts: &RunPlanOptions<'_>,
) -> Result<RunPlanSummary, String> {
    let results_dir = opts.results_dir;
    init_results_dir(results_dir).map_err(|e| e.to_string())?;
    clear_stop(results_dir);

    let mut tasks: Vec<Value> = plan
        .get("tasks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let bases = capture_bases(&tasks, results_dir, opts.dispatch_cwd, opts.force)?;
    write_manifest_snapshot(results_dir, plan).map_err(|e| e.to_string())?;

    let pid = std::process::id();
    let hb_ms = heartbeat_ms(cfg);
    write_heartbeat(results_dir, pid).map_err(|e| e.to_string())?;

    let task_ids: Vec<String> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    append_run_log(
        results_dir,
        &json!({
            "ts": clock::ms_to_iso(clock::now_ms()),
            "event": "run-start",
            "launcher": "rust",
            "pid": pid,
            "tasks": task_ids,
        }),
    )
    .map_err(|e| e.to_string())?;

    let concurrency = plan
        .get("concurrency")
        .and_then(Value::as_u64)
        .or_else(|| cfg.get("concurrency").and_then(Value::as_u64))
        .unwrap_or(8)
        .max(1) as usize;
    let min_free_mem_mb = cfg
        .get("minFreeMemMb")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    // Seed prior ok results for resume (unless --force or --redo).
    let redo_set: HashSet<&str> = opts.redo.iter().map(String::as_str).collect();
    let mut results: HashMap<String, Value> = HashMap::new();
    let mut states: HashMap<String, String> = HashMap::new();
    let mut executed_any = false;
    let mut cold: HashSet<String> = HashSet::new();

    for t in &tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !opts.force && !redo_set.contains(id) {
            let deps_cold = deps_of(t).iter().any(|d| cold.contains(d));
            if !deps_cold
                && let Some(prior) = read_result(results_dir, id)
            {
                if reusable(Some(&prior), t) {
                    results.insert(id.to_string(), prior);
                    states.insert(id.to_string(), "skipped".to_string());
                    continue;
                } else if prior.get("ok").and_then(Value::as_bool) == Some(true) {
                    let _ = append_run_log(
                        results_dir,
                        &json!({
                            "ts": clock::ms_to_iso(clock::now_ms()),
                            "event": "cache-miss",
                            "id": id,
                        }),
                    );
                }
            }
        }
        cold.insert(id.to_string());
        states.insert(id.to_string(), "pending".to_string());
    }

    let cancelled = Arc::new(AtomicBool::new(false));
    let mut stop_reason: Option<String> = None;
    let mut running: HashSet<String> = HashSet::new();
    let mut join_set: JoinSet<(String, TaskRunResult)> = JoinSet::new();
    let mut last_hb = clock::now_ms();
    let mut mem_parks = 0usize;

    loop {
        if stop_reason.is_none()
            && let Some(reason) = stop_requested(results_dir)
        {
            stop_reason = Some(if reason.is_empty() {
                "stop file".to_string()
            } else {
                reason
            });
            cancelled.store(true, Ordering::Relaxed);
        }

        let now = clock::now_ms();
        if now - last_hb >= hb_ms {
            let _ = write_heartbeat(results_dir, pid);
            last_hb = now;
        }

        // 1. Sweep blocked dependents of failed tasks
        let mut progressed = true;
        while progressed {
            progressed = false;
            let mut newly_expanded: Vec<Value> = Vec::new();
            for t in &tasks {
                let Some(id) = t.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if states.get(id).map(String::as_str) != Some("pending") {
                    continue;
                }
                let deps = deps_of(t);
                let any_failed = deps
                    .iter()
                    .any(|d| matches!(states.get(d).map(String::as_str), Some("failed" | "blocked")));
                if any_failed {
                    states.insert(id.to_string(), "blocked".to_string());
                    let r = TaskRunResult {
                        ok: false,
                        output: "blocked by failed dependency".to_string(),
                        error_code: Some("blocked".to_string()),
                        ..TaskRunResult::default()
                    };
                    let val = r.to_json(id, "blocked");
                    let _ = write_result(results_dir, id, &val);
                    results.insert(id.to_string(), val);
                    progressed = true;
                    continue;
                }
                let all_done = deps
                    .iter()
                    .all(|d| matches!(states.get(d).map(String::as_str), Some("ok" | "skipped")));
                if !all_done || stop_reason.is_some() {
                    continue;
                }

                // Evaluate `when` guard
                match eval_when(t, &results) {
                    Ok(false) => {
                        states.insert(id.to_string(), "skipped".to_string());
                        let r = TaskRunResult {
                            ok: true,
                            output: "skipped (when=false)".to_string(),
                            model: Some("skipped".to_string()),
                            ..TaskRunResult::default()
                        };
                        let val = r.to_json(id, "skipped");
                        let _ = write_result(results_dir, id, &val);
                        results.insert(id.to_string(), val);
                        progressed = true;
                        continue;
                    }
                    Err(e) => {
                        states.insert(id.to_string(), "failed".to_string());
                        let r = TaskRunResult {
                            ok: false,
                            output: e,
                            error_code: Some("when".to_string()),
                            ..TaskRunResult::default()
                        };
                        let val = r.to_json(id, "failed");
                        let _ = write_result(results_dir, id, &val);
                        results.insert(id.to_string(), val);
                        progressed = true;
                        continue;
                    }
                    Ok(true) => {}
                }

                // Settle deterministic agentless steps inline
                if let Some(kind) = inline_kind(t) {
                    executed_any = true;
                    let r = match kind {
                        InlineKind::Compute => run_compute(t, &results),
                        InlineKind::Aggregate => run_aggregate(t, &results),
                        InlineKind::Integrate => {
                            run_integrate(t, &results, &bases, cfg, results_dir, opts.dispatch_cwd)
                        }
                        InlineKind::ForEach => match expand_for_each(t, &results) {
                            Ok((res, clones)) => {
                                newly_expanded.extend(clones);
                                res
                            }
                            Err(e) => TaskRunResult {
                                ok: false,
                                output: e,
                                model: Some("forEach".to_string()),
                                error_code: Some("forEach".to_string()),
                                ..TaskRunResult::default()
                            },
                        },
                        InlineKind::Manifest => TaskRunResult {
                            ok: true,
                            output: "manifest expanded".to_string(),
                            model: Some("manifest".to_string()),
                            ..TaskRunResult::default()
                        },
                    };
                    let st = if r.ok { "ok" } else { "failed" };
                    let mut val = r.to_json(id, st);
                    val["taskKey"] = json!(task_key(t));
                    let _ = write_result(results_dir, id, &val);
                    results.insert(id.to_string(), val);
                    states.insert(id.to_string(), st.to_string());
                    progressed = true;
                }
            }
            for c in newly_expanded {
                if let Some(cid) = c.get("id").and_then(Value::as_str) {
                    states.insert(cid.to_string(), "pending".to_string());
                }
                tasks.push(c);
                progressed = true;
            }
        }

        // 2. Seat ready agent leaves up to concurrency (honouring memory valve for >1st leaf)
        if stop_reason.is_none() {
            let ready: Vec<Value> = tasks
                .iter()
                .filter(|t| {
                    let Some(id) = t.get("id").and_then(Value::as_str) else {
                        return false;
                    };
                    states.get(id).map(String::as_str) == Some("pending")
                        && inline_kind(t).is_none()
                        && deps_of(t)
                            .iter()
                            .all(|d| matches!(states.get(d).map(String::as_str), Some("ok" | "skipped")))
                })
                .cloned()
                .collect();

            for t in ready {
                if running.len() >= concurrency {
                    break;
                }
                if !running.is_empty()
                    && min_free_mem_mb > 0
                    && opts.io.available_mem_mb() < min_free_mem_mb
                {
                    mem_parks += 1;
                    break;
                }
                let id = t.get("id").and_then(Value::as_str).unwrap_or("leaf").to_string();
                states.insert(id.clone(), "running".to_string());
                running.insert(id.clone());
                executed_any = true;

                let dep_snap = results.clone();
                let bases_snap = bases.clone();
                let cfg_snap = cfg.clone();
                let io_snap = Io {
                    env: opts.io.env.clone(),
                    http: opts.io.http.clone(),
                    now_override: opts.io.now_override,
                    free_mem_mb_override: opts.io.free_mem_mb_override,
                    exit_drain_ms: opts.io.exit_drain_ms,
                    max_lines: opts.io.max_lines,
                };
                let plugin_root = opts.plugin_root.to_path_buf();
                let results_dir_buf = results_dir.to_path_buf();
                let cancel_flag = Arc::clone(&cancelled);
                let home = opts.governance_io.home.clone();
                let tree_roots = opts.governance_io.tree_roots.clone();
                let retry_delay_ms = opts.governance_io.retry_delay_ms;

                join_set.spawn(async move {
                    let lookup = |p: &Path| crate::git::repo_lookup(p);
                    let gov = GovernanceIo {
                        home,
                        tree_roots,
                        repo_lookup: &lookup,
                        retry_delay_ms,
                    };
                    let res = launch_leaf(
                        &t,
                        &dep_snap,
                        &bases_snap,
                        &cfg_snap,
                        &io_snap,
                        &plugin_root,
                        &results_dir_buf,
                        &gov,
                        Some(cancel_flag),
                    )
                    .await;
                    (id, res)
                });
            }
        }

        if running.is_empty() {
            break;
        }

        tokio::select! {
            Some(joined) = join_set.join_next() => {
                if let Ok((id, res)) = joined {
                    running.remove(&id);
                    let st = if res.ok { "ok" } else { "failed" };
                    results.insert(id.clone(), res.to_json(&id, st));
                    states.insert(id, st.to_string());
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }

    // Mark remaining pending tasks as failed:stopped when stopped
    if stop_reason.is_some() {
        for t in &tasks {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                continue;
            };
            if states.get(id).map(String::as_str) == Some("pending") {
                states.insert(id.to_string(), "failed".to_string());
                let r = TaskRunResult {
                    ok: false,
                    output: "stopped".to_string(),
                    error_code: Some("stopped".to_string()),
                    ..TaskRunResult::default()
                };
                let val = r.to_json(id, "failed");
                let _ = write_result(results_dir, id, &val);
                results.insert(id.to_string(), val);
            }
        }
    }

    // Reap any straggler leaf processes while claim is still held
    let leaf_recs = read_leaf_records(results_dir, hb_ms);
    if !leaf_recs.records.is_empty() {
        let _ = reap_and_log(results_dir, &leaf_recs.records, &ReapOptions::default());
    }

    // Build and write summary.json while claim is held
    let mut summary_tasks = Vec::new();
    let mut worktrees_kept = Vec::new();
    let mut all_ok = stop_reason.is_none();
    for t in &tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        let row = results
            .get(id)
            .cloned()
            .unwrap_or_else(|| json!({ "id": id, "state": "failed", "ok": false }));
        if row.get("state").and_then(Value::as_str) == Some("failed")
            || row.get("state").and_then(Value::as_str) == Some("blocked")
        {
            all_ok = false;
        }
        if let (Some(branch), Some(path)) = (
            row.get("branch").and_then(Value::as_str),
            row.get("worktree").and_then(Value::as_str),
        ) {
            worktrees_kept.push(json!({ "id": id, "branch": branch, "path": path }));
        }
        summary_tasks.push(row);
    }

    let mut summary = json!({
        "goal": plan.get("goal").cloned().unwrap_or(json!("")),
        "tasks": summary_tasks,
        "worktreesKept": worktrees_kept,
        "ok": all_ok,
        "stopped": stop_reason.is_some(),
        "memParks": mem_parks,
    });
    if let Some(ref reason) = stop_reason {
        summary["stopReason"] = json!(reason);
    }
    write_summary(results_dir, &summary).map_err(|e| e.to_string())?;

    let end_event = if stop_reason.is_some() { "run-stop" } else { "run-end" };
    let _ = append_run_log(
        results_dir,
        &json!({
            "ts": clock::ms_to_iso(clock::now_ms()),
            "event": end_event,
            "ok": all_ok,
        }),
    );

    let report_path = plan
        .get("digest")
        .and_then(|d| d.get("report"))
        .and_then(Value::as_str)
        .map(PathBuf::from);
    let _ = render_run_pages(results_dir, report_path.as_deref());
    run_end_cleanup(results_dir, cfg, opts.skip_reclaim);

    let nothing_reexecuted = !executed_any && !tasks.is_empty();
    let mut closing = format_closing(&summary, &results_dir.to_string_lossy());
    if nothing_reexecuted {
        closing = format!("NOTHING RE-EXECUTED — all tasks reused prior ok results.\n{closing}");
    }
    notify_run_complete(cfg, "Swarm complete", &closing);

    Ok(RunPlanSummary {
        ok: all_ok,
        stopped: stop_reason.is_some(),
        summary,
        closing_text: closing,
        nothing_reexecuted,
    })
}
