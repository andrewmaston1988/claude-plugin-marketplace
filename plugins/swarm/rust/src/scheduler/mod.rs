pub mod check_run;
pub mod closing;
pub mod commit_gate;
pub mod contract;
pub mod expansion;
pub mod launch;
pub mod reask;
pub mod result;
pub mod run_task;
pub mod session;
pub mod stale;
pub mod steps;

use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::task::JoinSet;

use crate::clock;
use crate::config::heartbeat_ms;
use crate::governance::GovernanceIo;
use crate::inline_steps::{InlineKind, inline_kind};
use crate::io::Io;
use crate::digest::build_digest_task;
use crate::results::lock::LockError;
use crate::results::log::{append_run_log, clear_stop, stop_requested, write_heartbeat};
use crate::results::store::{
    init_results_dir, write_manifest_snapshot, write_result,
};
use crate::run_bases::capture_bases;
use crate::scheduler::closing::{deps_of, finalize_run, log_task_state, seed_initial_states};
use crate::scheduler::expansion::apply_expansion;
use crate::scheduler::launch::{launch_leaf, tree_name};
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::session::reset_sessions;
use crate::scheduler::steps::{eval_when, run_aggregate, run_compute, run_integrate};
use crate::task_key::task_key;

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
    if plan.get("digest").is_some_and(Value::is_object)
        && !tasks
            .iter()
            .any(|t| t.get("id").and_then(Value::as_str) == Some(crate::leaf_ids::DIGEST_ID))
    {
        tasks.push(build_digest_task(plan));
    }
    let bases = capture_bases(&tasks, results_dir, opts.dispatch_cwd, opts.force)?;
    write_manifest_snapshot(results_dir, plan).map_err(|e| e.to_string())?;

    let pid = std::process::id();
    let hb_ms = heartbeat_ms(cfg);
    write_heartbeat(results_dir, pid).map_err(|e| e.to_string())?;

    let started_iso = clock::ms_to_iso(clock::now_ms());
    closing::emit_run_start(results_dir, &started_iso, pid, &tasks)?;

    let concurrency = plan
        .get("concurrency")
        .and_then(Value::as_u64)
        .or_else(|| cfg.get("concurrency").and_then(Value::as_u64))
        .unwrap_or(8)
        .max(1) as usize;
    let min_free_mem_mb = cfg.get("minFreeMemMb").and_then(Value::as_u64).unwrap_or(0);
    let valve_free_mem_mb = cfg.get("valveFreeMemMb").and_then(Value::as_u64).unwrap_or(0);

    let (mut results, mut states) = seed_initial_states(&tasks, results_dir, opts.force, opts.redo)?;
    closing::emit_skipped_run_log(&tasks, &states, &results, results_dir);
    reset_sessions(results_dir, &tasks, opts.force, opts.redo)?;
    let mut opened_trees: HashSet<String> = HashSet::new();
    let mut passed_guards: HashSet<String> = HashSet::new();
    let mut executed_any = false;

    let cancelled = Arc::new(AtomicBool::new(false));
    let mut stop_reason: Option<String> = None;
    let mut claim_lost_err: Option<String> = None;
    let mut running: HashSet<String> = HashSet::new();
    let mut running_order: Vec<(String, Arc<AtomicBool>)> = Vec::new();
    let mut valve_requeued: HashSet<String> = HashSet::new();
    let mut join_set: JoinSet<(String, TaskRunResult)> = JoinSet::new();
    let mut last_hb = clock::now_ms();
    let mut mem_parks = 0usize;
    let mut mem_parked = false;
    let mut truncations: Vec<Value> = Vec::new();

    loop {
        if claim_lost_err.is_none()
            && cancelled.load(Ordering::Relaxed)
            && stop_reason.is_none()
        {
            claim_lost_err = Some("engine claim lost".to_string());
        }
        if let Some(err) = claim_lost_err.take() {
            cancelled.store(true, Ordering::Relaxed);
            for (_, leaf_cancel) in &running_order {
                leaf_cancel.store(true, Ordering::Relaxed);
            }
            while join_set.join_next().await.is_some() {}
            return Err(err);
        }

        if stop_reason.is_none()
            && let Some(reason) = stop_requested(results_dir)
        {
            stop_reason = Some(if reason.is_empty() {
                "stop file".to_string()
            } else {
                reason
            });
            cancelled.store(true, Ordering::Relaxed);
            for (_, leaf_cancel) in &running_order {
                leaf_cancel.store(true, Ordering::Relaxed);
            }
        }

        let now = clock::now_ms();
        if now - last_hb >= hb_ms {
            if let Err(e) = write_heartbeat(results_dir, pid) {
                if matches!(e, LockError::ClaimLost(_)) {
                    claim_lost_err = Some(e.to_string());
                    continue;
                }
            }
            last_hb = now;
        }

        let mut progressed = true;
        while progressed && claim_lost_err.is_none() {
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
                let any_failed = deps.iter().any(|d| {
                    states
                        .get(d)
                        .map(String::as_str)
                        .is_some_and(crate::results::render::is_failed_state)
                });
                if any_failed {
                    states.insert(id.to_string(), "blocked".to_string());
                    let r = TaskRunResult {
                        ok: false,
                        output: "blocked by failed dependency".to_string(),
                        error_code: Some("blocked".to_string()),
                        ..TaskRunResult::default()
                    };
                    // No result file: it may still hold what an earlier attempt produced.
                    log_task_state(results_dir, id, "blocked", None);
                    results.insert(id.to_string(), r.to_json(id, "blocked"));
                    progressed = true;
                    continue;
                }
                let all_done = deps
                    .iter()
                    .all(|d| matches!(states.get(d).map(String::as_str), Some("ok" | "skipped")));
                if !all_done || stop_reason.is_some() {
                    continue;
                }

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
                        let _ = append_run_log(
                            results_dir,
                            &json!({
                                "ts": clock::ms_to_iso(clock::now_ms()),
                                "event": "state",
                                "id": id,
                                "state": "skipped",
                                "note": "when: false",
                            }),
                        );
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
                        if let Err(e) = write_result(results_dir, id, &val) {
                            claim_lost_err = Some(e.to_string());
                            break;
                        }
                        log_task_state(results_dir, id, "failed", Some(&r));
                        results.insert(id.to_string(), val);
                        progressed = true;
                        continue;
                    }
                    Ok(true) => {
                        if let Err(e) = stale::mark_below(results_dir, &tasks, t, &mut passed_guards) {
                            claim_lost_err = Some(e);
                            break;
                        }
                    }
                }

                if let Some(kind) = inline_kind(t) {
                    executed_any = true;
                    match kind {
                        InlineKind::ForEach | InlineKind::Manifest => {
                            if let Err(e) = apply_expansion(
                                kind,
                                id,
                                t,
                                results_dir,
                                &mut results,
                                &mut states,
                                &mut newly_expanded,
                                &mut truncations,
                            ) {
                                claim_lost_err = Some(e);
                                break;
                            }
                            progressed = true;
                        }
                        InlineKind::Compute | InlineKind::Aggregate | InlineKind::Integrate => {
                            opened_trees.extend(tree_name(t));
                            let r = match kind {
                                InlineKind::Compute => run_compute(t, &results),
                                InlineKind::Aggregate => run_aggregate(t, &results),
                                InlineKind::Integrate => {
                                    run_integrate(t, &results, &bases, cfg, results_dir, opts.dispatch_cwd, &opts.governance_io.home)
                                }
                                _ => unreachable!(),
                            };
                            let st = if r.ok { "ok" } else { "failed" };
                            let mut val = r.to_json(id, st);
                            let k = t
                                .get("_originalKey")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| task_key(t));
                            val["key"] = json!(k);
                            if let Err(e) = write_result(results_dir, id, &val) {
                                claim_lost_err = Some(e.to_string());
                                break;
                            }
                            log_task_state(results_dir, id, st, Some(&r));
                            results.insert(id.to_string(), val);
                            states.insert(id.to_string(), st.to_string());
                            progressed = true;
                        }
                    }
                }
            }
            if claim_lost_err.is_some() {
                break;
            }
            for c in newly_expanded {
                if let Some(cid) = c.get("id").and_then(Value::as_str).map(str::to_string) {
                    if states.get(&cid).map(String::as_str) == Some("morphed") {
                        if let Some(slot) = tasks
                            .iter_mut()
                            .find(|existing| existing.get("id").and_then(Value::as_str) == Some(cid.as_str()))
                        {
                            *slot = c;
                        }
                        states.insert(cid, "pending".to_string());
                        progressed = true;
                        continue;
                    }
                    states.entry(cid).or_insert_with(|| "pending".to_string());
                }
                tasks.push(c);
                progressed = true;
            }
        }
        if claim_lost_err.is_some() {
            continue;
        }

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

            let avail_mb = if !running.is_empty() && (min_free_mem_mb > 0 || valve_free_mem_mb > 0) {
                Some(opts.io.available_mem_mb())
            } else {
                None
            };
            let under_valve = valve_free_mem_mb > 0 && avail_mb.is_some_and(|a| a < valve_free_mem_mb);
            let under_min = min_free_mem_mb > 0 && avail_mb.is_some_and(|a| a < min_free_mem_mb);
            if under_valve && running_order.len() > 1
                && let Some((victim_id, victim_cancel)) = running_order.last()
                && !valve_requeued.contains(victim_id)
            {
                victim_cancel.store(true, Ordering::Relaxed);
                valve_requeued.insert(victim_id.clone());
                mem_parks += 1;
                mem_parked = true;
                let _ = append_run_log(
                    results_dir,
                    &json!({
                        "ts": clock::ms_to_iso(clock::now_ms()),
                        "event": "memory-valve",
                        "id": victim_id,
                        "freeMemMb": avail_mb.unwrap_or(0),
                    }),
                );
            }
            if !under_min && !under_valve {
                mem_parked = false;
            }
            for t in ready {
                if running.len() >= concurrency {
                    break;
                }
                if !running.is_empty() && (under_min || under_valve) {
                    if !mem_parked {
                        mem_parks += 1;
                        mem_parked = true;
                    }
                    break;
                }
                let id = t
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("leaf")
                    .to_string();
                if id == crate::leaf_ids::DIGEST_ID
                    && let Some(dir) = t.get("cwd").and_then(Value::as_str)
                {
                    let _ = std::fs::create_dir_all(dir);
                }
                let first_use = tree_name(&t).is_some_and(|n| opened_trees.insert(n));
                let reset_tree = opts.force && first_use;
                let leaf_cancel = Arc::new(AtomicBool::new(false));
                states.insert(id.clone(), "running".to_string());
                log_task_state(results_dir, &id, "running", None);
                running.insert(id.clone());
                running_order.push((id.clone(), Arc::clone(&leaf_cancel)));
                executed_any = true;

                let dep_snap = results.clone();
                let bases_snap = bases.clone();
                let cfg_snap = cfg.clone();
                let io_snap = Io {
                    env: opts.io.env.clone(),
                    http: opts.io.http.clone(),
                    now_override: opts.io.now_override,
                    free_mem_mb_override: opts.io.free_mem_mb_override.clone(),
                    exit_drain_ms: opts.io.exit_drain_ms,
                    max_lines: opts.io.max_lines,
                };
                let plugin_root = opts.plugin_root.to_path_buf();
                let results_dir_buf = results_dir.to_path_buf();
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
                        reset_tree,
                        Some(leaf_cancel),
                    )
                    .await;
                    (id, res)
                });
            }
        }

        if join_set.is_empty() {
            for id in running.drain() {
                states.insert(id.clone(), "failed".to_string());
                results.insert(
                    id.clone(),
                    json!({ "id": id, "state": "failed", "ok": false, "output": "leaf task panicked" }),
                );
            }
            break;
        }

        tokio::select! {
            Some(joined) = join_set.join_next() => {
                if let Ok((id, res)) = joined {
                    running.remove(&id);
                    running_order.retain(|(rid, _)| rid != &id);
                    if let Some(msg) = res.claim_lost {
                        claim_lost_err = Some(msg);
                        continue;
                    }
                    if valve_requeued.remove(&id) && !res.ok {
                        let _ = std::fs::remove_file(crate::results::store::result_path(results_dir, &id));
                        log_task_state(results_dir, &id, "pending", None);
                        states.insert(id, "pending".to_string());
                    } else {
                        let st = res.terminal_state();
                        log_task_state(results_dir, &id, st, Some(&res));
                        results.insert(id.clone(), res.to_json(&id, st));
                        states.insert(id, st.to_string());
                    }
                }
            }
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
        }
    }

    finalize_run(
        plan,
        &tasks,
        &mut states,
        &mut results,
        stop_reason.as_deref(),
        mem_parks,
        executed_any,
        hb_ms,
        cfg,
        results_dir,
        opts.skip_reclaim,
        &truncations,
        &started_iso,
    )
}

#[cfg(test)]
#[path = "scheduler_tests.rs"]
mod tests;
