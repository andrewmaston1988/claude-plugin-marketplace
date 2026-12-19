use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::clock;
use crate::leaf_records::read_leaf_records;
use crate::md_to_html::render_run_pages;
use crate::notify::notify_run_complete;
use crate::reap::{ReapOptions, fallback_warning, reap_and_log};
use crate::reclaim::run_end_cleanup;
use crate::results::log::append_run_log;
use crate::results::render::format_closing;
use crate::results::store::{read_result, write_result, write_summary};
use crate::scheduler::RunPlanSummary;
use crate::scheduler::run_task::TaskRunResult;
use crate::task_key::{dependents_closure, reusable};

pub fn deps_of(task: &Value) -> Vec<String> {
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

/// Seed initial `results` and `states` from cached ok rows, invalidating `--redo` and its
/// full transitive dependent closure (regardless of task declaration order).
pub fn seed_initial_states(
    tasks: &[Value],
    results_dir: &Path,
    force: bool,
    redo: &[String],
) -> Result<(HashMap<String, Value>, HashMap<String, String>), String> {
    let redo_seeds: HashSet<String> = redo.iter().cloned().collect();
    let mut cold: HashSet<String> = dependents_closure(tasks, &redo_seeds);
    let mut results: HashMap<String, Value> = HashMap::new();
    let mut states: HashMap<String, String> = HashMap::new();

    for t in tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !force && !cold.contains(id) {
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
    for id in dependents_closure(tasks, &cold) {
        if states.get(&id).map(String::as_str) == Some("skipped") {
            results.remove(&id);
            states.insert(id, "pending".to_string());
        }
    }
    Ok((results, states))
}

/// Finalize a run while `engine.lock` is still held: mark remaining pending tasks stopped,
/// reap stragglers, write `summary.json`, append `run-end`/`run-stop`, render pages, and reclaim.
#[allow(clippy::too_many_arguments)]
pub fn finalize_run(
    plan: &Value,
    tasks: &[Value],
    states: &mut HashMap<String, String>,
    results: &mut HashMap<String, Value>,
    stop_reason: Option<&str>,
    mem_parks: usize,
    executed_any: bool,
    hb_ms: i64,
    cfg: &Value,
    results_dir: &Path,
    skip_reclaim: bool,
) -> Result<RunPlanSummary, String> {
    if stop_reason.is_some() {
        for t in tasks {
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
                write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
                results.insert(id.to_string(), val);
            }
        }
    }

    let leaf_recs = read_leaf_records(results_dir, hb_ms);
    let reap_warning = if !leaf_recs.records.is_empty() {
        reap_and_log(results_dir, &leaf_recs.records, &ReapOptions::default())
            .failure
            .map(|f| fallback_warning(&f.ids, Some(&f.reason)))
    } else {
        None
    };

    let mut summary_tasks = Vec::new();
    let mut worktrees_kept = Vec::new();
    let mut all_ok = stop_reason.is_none();
    for t in tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        let row = results
            .get(id)
            .cloned()
            .unwrap_or_else(|| json!({ "id": id, "state": "failed", "ok": false }));
        if matches!(
            row.get("state").and_then(Value::as_str),
            Some("failed" | "blocked")
        ) {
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

    let finished_iso = clock::ms_to_iso(clock::now_ms());
    let mut summary = json!({
        "goal": plan.get("goal").cloned().unwrap_or(json!("")),
        "finished": finished_iso,
        "tasks": summary_tasks,
        "worktreesKept": worktrees_kept,
        "ok": all_ok,
        "stopped": stop_reason.is_some(),
        "memParks": mem_parks,
    });
    if let Some(reason) = stop_reason {
        summary["stopReason"] = json!(reason);
    }
    write_summary(results_dir, &summary).map_err(|e| e.to_string())?;

    let end_event = if stop_reason.is_some() {
        "run-stop"
    } else {
        "run-end"
    };
    append_run_log(
        results_dir,
        &json!({
            "ts": finished_iso,
            "event": end_event,
            "ok": all_ok,
        }),
    )
    .map_err(|e| e.to_string())?;

    let wants_report = plan
        .get("digest")
        .and_then(|d| d.get("report"))
        .is_some_and(|v| v.as_bool() == Some(true) || v.as_str().is_some_and(|s| !s.is_empty()));
    let report_path = wants_report.then(|| results_dir.join("report.html"));
    let _ = render_run_pages(results_dir, report_path.as_deref());
    run_end_cleanup(results_dir, cfg, skip_reclaim);

    let nothing_reexecuted = !executed_any && !tasks.is_empty();
    let mut closing = format_closing(&summary, &results_dir.to_string_lossy());
    if let Some(warn) = reap_warning {
        closing = format!("{closing}\n{warn}");
    }
    if nothing_reexecuted {
        closing = format!("NOTHING RE-EXECUTED — all tasks reused prior ok results.\n{closing}");
    }
    notify_run_complete(cfg, if all_ok { "ok" } else { "failed" }, &closing);

    Ok(RunPlanSummary {
        ok: all_ok,
        stopped: stop_reason.is_some(),
        summary,
        closing_text: closing,
        nothing_reexecuted,
    })
}
