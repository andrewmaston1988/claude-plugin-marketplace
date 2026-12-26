pub mod admit;
pub mod check_run;
pub mod classify;
pub mod closing;
pub mod commit_gate;
pub mod contract;
pub mod contract_eval;
pub mod expansion;
pub mod for_each;
pub mod integrate;
pub mod launch;
pub mod preflight;
pub mod reask;
pub mod result;
pub mod retry;
pub mod run_task;
pub mod session;
pub mod spend;
pub mod stale;
pub mod steps;
pub mod tree_group;
pub mod tree_sampler;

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
use crate::results::log::{append_run_log, stop_requested, write_heartbeat};
use crate::results::render::RosterPrinter;
use crate::results::store::{
    init_results_dir, write_manifest_snapshot, write_result,
};
use crate::run_bases::capture_bases;
use crate::scheduler::closing::{deps_of, finalize_run, log_task_state, seed_initial_states};
use crate::scheduler::expansion::apply_expansion;
use crate::scheduler::integrate::run_integrate;
use crate::scheduler::launch::tree_name;
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::session::reset_sessions;
use crate::scheduler::steps::{eval_when, run_aggregate, run_compute};
use crate::task_key::task_key;
use crate::task_state::TaskState;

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
/// Claim it with `RUN_VERB`, which clears the last run's stop; one left behind stops this run.
pub async fn run_plan(
    plan: &Value,
    cfg: &Value,
    opts: &RunPlanOptions<'_>,
) -> Result<RunPlanSummary, String> {
    let results_dir = opts.results_dir;
    init_results_dir(results_dir).map_err(|e| e.to_string())?;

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
    let seed = seed_initial_states(&tasks, results_dir, opts.force, opts.redo);
    // Judged before anything is written: a refused run must leave the last one as it was.
    let warnings = preflight::check(cfg, &opts.governance_io.home, &tasks, &seed, results_dir)?;
    seed.mark(&tasks, results_dir)?;
    let (mut results, mut states) = (seed.results, seed.states);
    let bases = capture_bases(&tasks, results_dir, opts.dispatch_cwd, opts.force)?;
    write_manifest_snapshot(results_dir, plan).map_err(|e| e.to_string())?;
    preflight::show_warnings(results_dir, &warnings);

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
    let limits = admit::MemoryLimits::from_cfg(cfg);

    closing::emit_seeded_run_log(&tasks, &states, &results, results_dir);
    reset_sessions(results_dir, &tasks, opts.force, opts.redo)?;
    // A leaf named by `--redo`, or below one, is redone cold: it replaces its result.
    let redo_seeds: HashSet<String> = opts.redo.iter().cloned().collect();
    let cold_ids = crate::task_key::dependents_closure(&tasks, &redo_seeds);
    let mut opened_trees: HashSet<String> = HashSet::new();
    let mut executed_any = false;

    let cancelled = Arc::new(AtomicBool::new(false));
    let mut stop_reason: Option<String> = None;
    let mut claim_lost_err: Option<String> = None;
    let mut running: HashSet<String> = HashSet::new();
    let mut running_order: Vec<(String, Arc<AtomicBool>)> = Vec::new();
    let mut valve = admit::Valve::default();
    let mut spend = spend::Spend::new();
    let tree_sampler = tree_sampler::TreeSampler::new();
    let mut join_set: JoinSet<(String, TaskRunResult)> = JoinSet::new();
    let mut last_hb = clock::now_ms();
    let mut roster = RosterPrinter::new();
    let quiet_warn_ms = crate::config::quiet_warn_ms(cfg);
    let mut truncations: Vec<Value> = Vec::new();
    // Each leaf that met a quota limit, with the provider's message.
    let mut quota_hits: Vec<(String, String)> = Vec::new();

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
            tree_sampler.sample(results_dir, hb_ms);
        }

        let mut progressed = true;
        while progressed && claim_lost_err.is_none() {
            progressed = false;
            let mut newly_expanded = expansion::ExpansionBatch::default();
            for t in &tasks {
                let Some(id) = t.get("id").and_then(Value::as_str) else {
                    continue;
                };
                if states.get(id) != Some(&TaskState::Pending) {
                    continue;
                }
                let deps = deps_of(t);
                let any_failed = deps
                    .iter()
                    .any(|d| states.get(d).is_some_and(TaskState::is_failed));
                if any_failed {
                    states.insert(id.to_string(), TaskState::Blocked);
                    let r = TaskRunResult {
                        ok: false,
                        output: "blocked by failed dependency".to_string(),
                        error_code: Some("blocked".to_string()),
                        ..TaskRunResult::default()
                    };
                    // No result file: it may still hold what an earlier attempt produced.
                    log_task_state(results_dir, id, &TaskState::Blocked, None);
                    results.insert(id.to_string(), r.to_json(id, &TaskState::Blocked));
                    progressed = true;
                    continue;
                }
                let all_done = deps
                    .iter()
                    .all(|d| admit::settled_ok(&states, d));
                if !all_done || stop_reason.is_some() {
                    continue;
                }

                match eval_when(t, &results) {
                    Ok(false) => {
                        states.insert(id.to_string(), TaskState::Skipped);
                        let r = closing::skipped_result();
                        let val = r.to_json(id, &TaskState::Skipped);
                        let _ = append_run_log(
                            results_dir,
                            &json!({
                                "ts": clock::ms_to_iso(clock::now_ms()),
                                "event": "state",
                                "id": id,
                                "state": TaskState::Skipped.as_str(),
                                "note": "when: false",
                            }),
                        );
                        results.insert(id.to_string(), val);
                        progressed = true;
                        continue;
                    }
                    Err(e) => {
                        states.insert(id.to_string(), TaskState::Failed);
                        let r = TaskRunResult {
                            ok: false,
                            output: e,
                            error_code: Some("when".to_string()),
                            ..TaskRunResult::default()
                        };
                        let val = r.to_json(id, &TaskState::Failed);
                        if let Err(e) = write_result(results_dir, id, &val) {
                            claim_lost_err = Some(e.to_string());
                            break;
                        }
                        log_task_state(results_dir, id, &TaskState::Failed, Some(&r));
                        results.insert(id.to_string(), val);
                        progressed = true;
                        continue;
                    }
                    Ok(true) => {}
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
                                    run_integrate(t, &results, &bases, cfg, results_dir, opts.dispatch_cwd, &opts.governance_io.home, opts.force)
                                }
                                _ => unreachable!(),
                            };
                            let st = if r.ok { TaskState::Ok } else { TaskState::Failed };
                            let mut val = r.to_json(id, &st);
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
                            log_task_state(results_dir, id, &st, Some(&r));
                            results.insert(id.to_string(), val);
                            states.insert(id.to_string(), st);
                            progressed = true;
                        }
                    }
                }
            }
            if claim_lost_err.is_some() {
                break;
            }
            let expanded = !newly_expanded.is_empty();
            for morphed in newly_expanded.morphed_parents {
                if let Some(pid) = morphed.get("id").and_then(Value::as_str).map(str::to_string) {
                    if let Some(slot) = tasks
                        .iter_mut()
                        .find(|existing| existing.get("id").and_then(Value::as_str) == Some(pid.as_str()))
                    {
                        *slot = morphed;
                        states.insert(pid, TaskState::Pending);
                        progressed = true;
                    }
                }
            }
            for c in newly_expanded.children {
                if let Some(cid) = c.get("id").and_then(Value::as_str).map(str::to_string) {
                    states.entry(cid).or_insert(TaskState::Pending);
                }
                tasks.push(c);
                progressed = true;
            }
            // Leaves that have just come into being wait on the same limits as the rest.
            for (hit, message) in quota_hits.iter().filter(|_| expanded) {
                preflight::mark_waiting_on_quota(
                    &tasks,
                    &mut states,
                    &mut results,
                    results_dir,
                    hit,
                    message,
                    &cold_ids,
                );
            }
        }
        if claim_lost_err.is_some() {
            continue;
        }

        if stop_reason.is_none() {
            let started = admit::admit_ready(
                &tasks,
                concurrency,
                &mut running,
                &mut running_order,
                &mut valve,
                &mut opened_trees,
                &mut states,
                &results,
                &bases,
                cfg,
                opts,
                &mut join_set,
                &limits,
                &cold_ids,
            );
            if started > 0 {
                executed_any = true;
            }
        }

        // Once per pass, however many leaves changed in it.
        roster.print(results_dir, &states, clock::now_ms(), quiet_warn_ms, hb_ms);

        if join_set.is_empty() {
            for id in running.drain() {
                states.insert(id.clone(), TaskState::Failed);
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
                    if valve.was_requeued(&id) && !res.ok {
                        let _ = std::fs::remove_file(crate::results::store::result_path(results_dir, &id));
                        log_task_state(results_dir, &id, &TaskState::Pending, None);
                        states.insert(id, TaskState::Pending);
                    } else {
                        let st = res.terminal_state();
                        log_task_state(results_dir, &id, &st, Some(&res));
                        results.insert(id.clone(), res.to_json(&id, &st));
                        let limit = if st == TaskState::Quota { Some(res.output.clone()) } else { res.kept_on_quota.clone() };
                        if let Some(message) = limit {
                            preflight::mark_waiting_on_quota(
                                &tasks,
                                &mut states,
                                &mut results,
                                results_dir,
                                &id,
                                &message,
                                &cold_ids,
                            );
                            quota_hits.push((id.clone(), message));
                        }
                        states.insert(id, st);
                        spend.observe(&res, cfg, &tasks, &states, results_dir);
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
        valve.parks(),
        executed_any,
        hb_ms,
        cfg,
        results_dir,
        opts.skip_reclaim,
        &truncations,
        &started_iso,
        &opts.governance_io.home,
    )
}

#[cfg(test)]
#[path = "scheduler_tests.rs"]
mod tests;
