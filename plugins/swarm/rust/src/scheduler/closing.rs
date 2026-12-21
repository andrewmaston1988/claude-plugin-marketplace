use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::clock;
use crate::inline_steps::InlineKind;
use crate::leaf_records::read_leaf_records;
use crate::md_to_html::render_run_pages;
use crate::notify::notify_run_complete;
use crate::reap::{ReapOptions, fallback_warning, reap_and_log};
use crate::reclaim::run_end_cleanup;
use crate::results::log::append_run_log;

pub fn emit_run_start(
    results_dir: &Path,
    started_iso: &str,
    pid: u32,
    tasks: &[Value],
) -> Result<(), String> {
    let task_meta: Vec<Value> = tasks
        .iter()
        .filter_map(|t| {
            let id = t.get("id").and_then(Value::as_str)?;
            let mut m = serde_json::Map::new();
            m.insert("id".to_string(), json!(id));
            if let Some(model) = t.get("model").and_then(Value::as_str) {
                m.insert("model".to_string(), json!(model));
            }
            if let Some(provider) = t.get("provider").and_then(Value::as_str) {
                m.insert("provider".to_string(), json!(provider));
            }
            Some(Value::Object(m))
        })
        .collect();
    let mut evt = json!({
        "ts": started_iso,
        "event": "run-start",
        "pid": pid,
        "tasks": task_meta,
    });
    if let Some(launcher) = std::env::var("CODEX_SESSION_ID")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::env::var("CLAUDE_CODE_SESSION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
    {
        evt["launcher"] = json!(launcher);
    }
    append_run_log(results_dir, &evt).map_err(|e| e.to_string())
}

pub(crate) fn log_task_state(results_dir: &Path, id: &str, st: &str, res: Option<&TaskRunResult>) {
    let mut ev = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "id": id, "state": st });
    if let Some(r) = res {
        ev["durationMs"] = json!(r.duration_ms);
        ev["tokens"] = json!({
            "input": r.tokens.input,
            "output": r.tokens.output,
            "cacheCreation": r.tokens.cache_creation,
            "cacheRead": r.tokens.cache_read,
        });
        if let Some(turns) = r.num_turns {
            ev["numTurns"] = json!(turns);
        }
    }
    let _ = append_run_log(results_dir, &ev);
}
use crate::results::render::format_closing;
use crate::results::store::{read_result, write_result, write_summary};
use crate::scheduler::RunPlanSummary;
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::steps::{expand_child_plan, expand_for_each};
use crate::task_key::{dependents_closure, reusable, task_key};

pub use crate::task_key::deps_of;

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

/// Emit `state: "skipped"` events into `run.log` after a resumed `run-start` so
/// `runlog` replay and the dashboard show reused tasks as skipped instead of pending.
pub fn emit_skipped_run_log(
    tasks: &[Value],
    states: &HashMap<String, String>,
    results: &HashMap<String, Value>,
    results_dir: &Path,
) {
    for t in tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if states.get(id).map(String::as_str) != Some("skipped") {
            continue;
        }
        let mut ev = serde_json::Map::new();
        ev.insert("ts".to_string(), json!(clock::ms_to_iso(clock::now_ms())));
        ev.insert("id".to_string(), json!(id));
        ev.insert("state".to_string(), json!("skipped"));
        if let Some(prior) = results.get(id) {
            if let Some(d) = prior.get("durationMs").and_then(Value::as_i64) {
                ev.insert("durationMs".to_string(), json!(d));
            }
            if let Some(tok) = prior.get("tokens") {
                ev.insert("tokens".to_string(), tok.clone());
            }
            if let Some(turns) = prior.get("numTurns").and_then(Value::as_u64) {
                ev.insert("numTurns".to_string(), json!(turns));
            }
        }
        let _ = append_run_log(results_dir, &Value::Object(ev));
    }
}

/// Expand a `forEach` or `childPlan` task and morph the parent into a waiting aggregate while
/// preserving its original definition key (`_originalKey`). Returns `Ok(true)` on progress,
/// `Err(msg)` on claim/write failure.
pub fn apply_expansion(
    kind: InlineKind,
    id: &str,
    t: &Value,
    results_dir: &Path,
    results: &mut HashMap<String, Value>,
    states: &mut HashMap<String, String>,
    newly_expanded: &mut Vec<Value>,
    truncations: &mut Vec<Value>,
) -> Result<(), String> {
    let orig_key = t
        .get("_originalKey")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| task_key(t));
    let outcome = match kind {
        InlineKind::ForEach => expand_for_each(t, results).map(|(ids, children, trunc)| {
            if let Some((kept, total)) = trunc {
                truncations.push(json!({ "kind": "forEach", "id": id, "kept": kept, "total": total }));
                let _ = append_run_log(
                    results_dir,
                    &json!({
                        "ts": clock::ms_to_iso(clock::now_ms()),
                        "event": "expand",
                        "id": id,
                        "selected": kept,
                        "total": total,
                        "truncated": true,
                    }),
                );
            }
            (ids, None, children)
        }),
        InlineKind::Manifest => expand_child_plan(t).map(|(sink_map, children)| {
            let ids: Vec<String> = children
                .iter()
                .filter_map(|c| c.get("id").and_then(Value::as_str).map(str::to_string))
                .collect();
            (ids, Some(sink_map), children)
        }),
        _ => return Ok(()),
    };
    match outcome {
        Ok((child_ids, sink_map, children)) => {
            let mut morphed = t.as_object().cloned().unwrap_or_default();
            for k in ["forEach", "maxItems", "childPlan", "manifest", "dependsOn"] {
                morphed.remove(k);
            }
            morphed.insert("aggregate".to_string(), json!(true));
            morphed.insert("after".to_string(), json!(child_ids));
            morphed.insert("_originalKey".to_string(), json!(orig_key));
            if let Some(sm) = sink_map {
                morphed.insert("_sinkMap".to_string(), Value::Object(sm));
            }
            newly_expanded.push(Value::Object(morphed));
            newly_expanded.extend(children);
            states.insert(id.to_string(), "morphed".to_string());
        }
        Err(e) => {
            let tag = if kind == InlineKind::ForEach { "forEach" } else { "manifest" };
            let r = TaskRunResult {
                ok: false,
                output: e,
                model: Some(tag.to_string()),
                error_code: Some(tag.to_string()),
                ..TaskRunResult::default()
            };
            let mut val = r.to_json(id, "failed");
            val["key"] = json!(orig_key);
            write_result(results_dir, id, &val).map_err(|e| e.to_string())?;
            results.insert(id.to_string(), val);
            states.insert(id.to_string(), "failed".to_string());
        }
    }
    Ok(())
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
    truncations: &[Value],
    started_iso: &str,
) -> Result<RunPlanSummary, String> {
    if stop_reason.is_some() {
        for t in tasks {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                continue;
            };
            if states.get(id).map(String::as_str) == Some("pending") {
                states.insert(id.to_string(), "failed:stopped".to_string());
                let r = TaskRunResult {
                    ok: false,
                    output: "stopped".to_string(),
                    error_code: Some("stopped".to_string()),
                    ..TaskRunResult::default()
                };
                let val = r.to_json(id, "failed:stopped");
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
    let mut coverage_gaps = Vec::new();
    let mut all_ok = stop_reason.is_none();
    let mut digest_failed = false;
    let mut total_tokens = crate::tokens::Tokens::default();
    for t in tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        let row = results
            .get(id)
            .cloned()
            .unwrap_or_else(|| json!({ "id": id, "state": "failed", "ok": false }));
        if let Some(tok) = row.get("tokens").and_then(crate::tokens::Tokens::from_value) {
            total_tokens = total_tokens.add(tok);
        }
        if row
            .get("state")
            .and_then(Value::as_str)
            .is_some_and(crate::results::render::is_failed_state)
        {
            if id == crate::leaf_ids::DIGEST_ID {
                digest_failed = true;
            } else {
                all_ok = false;
            }
        }
        if let (Some(branch), Some(path)) = (
            row.get("branch").and_then(Value::as_str),
            row.get("worktree").and_then(Value::as_str),
        ) {
            worktrees_kept.push(json!({ "id": id, "name": id, "branch": branch, "path": path }));
        }
        if let Some(cov) = row.get("coverage").and_then(Value::as_object)
            && cov.get("status").and_then(Value::as_str) != Some("complete")
        {
            let mut gap = cov.clone();
            gap.insert("id".to_string(), json!(id));
            coverage_gaps.push(Value::Object(gap));
        }
        summary_tasks.push(row);
    }

    if let Some(digest_row) = results.get(crate::leaf_ids::DIGEST_ID)
        && digest_row.get("ok").and_then(Value::as_bool) == Some(true)
        && let Some(text) = digest_row.get("output").and_then(Value::as_str)
    {
        let _ = crate::fsx::write_text_atomic(&results_dir.join("digest.md"), text);
    }

    let finished_iso = clock::ms_to_iso(clock::now_ms());
    let mut summary = json!({
        "goal": plan.get("goal").cloned().unwrap_or(json!("")),
        "started": started_iso,
        "finished": finished_iso,
        "tasks": summary_tasks,
        "totalTokens": total_tokens.to_value(),
        "worktreesKept": worktrees_kept,
        "ok": all_ok,
        "stopped": stop_reason.is_some(),
        "memParks": mem_parks,
    });
    if digest_failed {
        summary["digestFailed"] = json!(true);
    }
    if !truncations.is_empty() {
        summary["truncations"] = Value::Array(truncations.to_vec());
    }
    if !coverage_gaps.is_empty() {
        summary["coverageGaps"] = Value::Array(coverage_gaps);
    }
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
    let report_md = wants_report.then(|| results_dir.join("report.md"));
    if let Some(ref rpath) = report_md
        && rpath.exists()
        && let Ok(existing) = std::fs::read_to_string(rpath)
        && !existing.contains("## Run provenance")
        && !existing.contains("\n*Run: ")
    {
        let prov = crate::results::render::render_provenance_footnote(&summary);
        let _ = crate::fsx::write_text_atomic(rpath, &format!("{}\n\n{prov}", existing.trim_end()));
    }
    let render_warn = render_run_pages(results_dir, report_md.as_deref()).err();
    run_end_cleanup(results_dir, cfg, skip_reclaim);

    let nothing_reexecuted = !executed_any && !tasks.is_empty();
    let mut closing = format_closing(&summary, &results_dir.to_string_lossy());
    for tr in truncations {
        let tid = tr.get("id").and_then(Value::as_str).unwrap_or("?");
        let kept = tr
            .get("kept")
            .or_else(|| tr.get("selected"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let tot = tr.get("total").and_then(Value::as_u64).unwrap_or(0);
        closing = format!("{closing}\n⚠ {tid}: truncated to {kept} of {tot} items (maxItems cap)");
    }
    if let Some(warn) = reap_warning {
        closing = format!("{closing}\n{warn}");
    }
    if let Some(err) = render_warn {
        closing = format!("{closing}\n⚠ report render failed: {err}");
    }
    if nothing_reexecuted {
        closing = format!("NOTHING RE-EXECUTED — all tasks reused prior ok results.\n{closing}");
    }
    let digest_path = results_dir.join("digest.md");
    let digest_str = digest_path
        .exists()
        .then(|| digest_path.to_string_lossy().into_owned())
        .unwrap_or_default();
    let summary_str = results_dir.join("summary.json").to_string_lossy().into_owned();
    notify_run_complete(
        cfg,
        if all_ok { "ok" } else { "failed" },
        &digest_str,
        &summary_str,
        &closing,
    );

    Ok(RunPlanSummary {
        ok: all_ok,
        stopped: stop_reason.is_some(),
        summary,
        closing_text: closing,
        nothing_reexecuted,
    })
}
