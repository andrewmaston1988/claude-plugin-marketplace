pub mod check_run;
pub mod closing;
pub mod commit_gate;
pub mod contract;
pub mod launch;
pub mod reask;
pub mod run_task;
pub mod steps;

use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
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
    init_results_dir, read_result, write_manifest_snapshot, write_result,
};
use crate::run_bases::capture_bases;
use crate::scheduler::closing::finalize_run;
use crate::scheduler::launch::launch_leaf;
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::steps::{
    eval_when, expand_child_plan, expand_for_each, run_aggregate, run_compute, run_integrate,
};
use crate::task_key::{dependents_closure, reusable, task_key};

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
    if let Some(from) = task
        .get("forEach")
        .and_then(|f| f.get("from"))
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
    if plan.get("digest").is_some_and(Value::is_object)
        && !tasks
            .iter()
            .any(|t| t.get("id").and_then(Value::as_str) == Some("__digest"))
    {
        tasks.push(build_digest_task(plan));
    }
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
    let min_free_mem_mb = cfg.get("minFreeMemMb").and_then(Value::as_u64).unwrap_or(0);

    let redo_seeds: HashSet<String> = opts.redo.iter().cloned().collect();
    let redo_closure = dependents_closure(&tasks, &redo_seeds);
    let mut results: HashMap<String, Value> = HashMap::new();
    let mut states: HashMap<String, String> = HashMap::new();
    let mut executed_any = false;
    let mut cold: HashSet<String> = redo_closure;

    for t in &tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !opts.force && !cold.contains(id) {
            let deps_cold = deps_of(t).iter().any(|d| cold.contains(d));
            if !deps_cold
                && let Some(prior) = read_result(results_dir, id)
            {
                if reusable(Some(&prior), t) {
                    results.insert(id.to_string(), prior);
                    states.insert(id.to_string(), "skipped".to_string());
                    continue;
                } else if prior.get("ok").and_then(Value::as_bool) == Some(true) {
                    append_run_log(
                        results_dir,
                        &json!({
                            "ts": clock::ms_to_iso(clock::now_ms()),
                            "event": "cache-miss",
                            "id": id,
                        }),
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
        cold.insert(id.to_string());
        states.insert(id.to_string(), "pending".to_string());
    }
    // Second pass: ensure any task declared BEFORE a cold dependency is also invalidated.
    let all_cold = dependents_closure(&tasks, &cold);
    for id in all_cold {
        if states.get(&id).map(String::as_str) == Some("skipped") {
            results.remove(&id);
            states.insert(id, "pending".to_string());
        }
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
            if let Err(e) = write_heartbeat(results_dir, pid) {
                if matches!(e, LockError::ClaimLost(_)) {
                    cancelled.store(true, Ordering::Relaxed);
                    return Err(e.to_string());
                }
            }
            last_hb = now;
        }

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
                    write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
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
                        write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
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
                        write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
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
                            let expanded = if kind == InlineKind::ForEach {
                                expand_for_each(t, &results)
                            } else {
                                expand_child_plan(t)
                            };
                            match expanded {
                                Ok((child_ids, children)) => {
                                    // Morph parent into an aggregate over its expanded children
                                    // so dependents wait for all children to settle first.
                                    let mut morphed = t.as_object().cloned().unwrap_or_default();
                                    morphed.remove("forEach");
                                    morphed.remove("maxItems");
                                    morphed.remove("childPlan");
                                    morphed.remove("manifest");
                                    morphed.insert("aggregate".to_string(), json!(true));
                                    morphed.insert("after".to_string(), json!(child_ids));
                                    morphed.remove("dependsOn");
                                    newly_expanded.push(Value::Object(morphed));
                                    newly_expanded.extend(children);
                                    states.insert(id.to_string(), "morphed".to_string());
                                    progressed = true;
                                }
                                Err(e) => {
                                    let r = TaskRunResult {
                                        ok: false,
                                        output: e,
                                        model: Some(
                                            if kind == InlineKind::ForEach { "forEach" } else { "manifest" }
                                                .to_string(),
                                        ),
                                        error_code: Some(
                                            if kind == InlineKind::ForEach { "forEach" } else { "manifest" }
                                                .to_string(),
                                        ),
                                        ..TaskRunResult::default()
                                    };
                                    let mut val = r.to_json(id, "failed");
                                    val["key"] = json!(task_key(t));
                                    write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
                                    results.insert(id.to_string(), val);
                                    states.insert(id.to_string(), "failed".to_string());
                                    progressed = true;
                                }
                            }
                        }
                        InlineKind::Compute | InlineKind::Aggregate | InlineKind::Integrate => {
                            let r = match kind {
                                InlineKind::Compute => run_compute(t, &results),
                                InlineKind::Aggregate => run_aggregate(t, &results),
                                InlineKind::Integrate => {
                                    run_integrate(t, &results, &bases, cfg, results_dir, opts.dispatch_cwd)
                                }
                                _ => unreachable!(),
                            };
                            let st = if r.ok { "ok" } else { "failed" };
                            let mut val = r.to_json(id, st);
                            val["key"] = json!(task_key(t));
                            write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
                            results.insert(id.to_string(), val);
                            states.insert(id.to_string(), st.to_string());
                            progressed = true;
                        }
                    }
                }
            }
            for c in newly_expanded {
                if let Some(cid) = c.get("id").and_then(Value::as_str).map(str::to_string) {
                    if states.get(&cid).map(String::as_str) == Some("morphed") {
                        // Replace the original parent task in-place with the morphed aggregate.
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
                    states.insert(cid, "pending".to_string());
                }
                tasks.push(c);
                progressed = true;
            }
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
                let id = t
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("leaf")
                    .to_string();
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

        if join_set.is_empty() {
            // If any task panicked earlier, clear any leftover running entries so we never hang.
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
                    let st = if res.ok { "ok" } else { "failed" };
                    results.insert(id.clone(), res.to_json(&id, st));
                    states.insert(id, st.to_string());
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
    )
}
