use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::clock;
use crate::leaf_records::read_leaf_records;
use crate::md_to_html::render_run_pages;
use crate::notify::notify_run_complete;
use crate::reap::{ReapOptions, fallback_warning, reap_end_of_run};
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

/// A step its `when` skipped carries nothing: `{{result:}}` inlines an empty string and an
/// expression over it sees `null`, as if the task had never produced a value.
pub fn skipped_result() -> TaskRunResult {
    TaskRunResult {
        ok: true,
        output: String::new(),
        output_json: Some(Value::Null),
        model: Some("skipped".to_string()),
        ..TaskRunResult::default()
    }
}

pub(crate) fn log_task_state(results_dir: &Path, id: &str, st: &TaskState, res: Option<&TaskRunResult>) {
    let mut ev = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "id": id, "state": st.as_str() });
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
use crate::results::closing_block::cut_line;
use crate::results::render::format_closing;
use crate::results::store::{read_result, write_summary};
use crate::scheduler::RunPlanSummary;
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::stale::{mark_one, mark_replaced, replaced_by, unsettled_guards};
use crate::task_key::{dependents_closure, reusable};
use crate::task_state::TaskState;

pub use crate::task_key::deps_of;

/// The stored ok result a task can reuse. One an edited task cannot reuse is noted in `run.log`
/// and marked stale, and its session is reset.
pub(crate) fn reusable_result(results_dir: &Path, id: &str, t: &Value) -> Result<Option<Value>, String> {
    let Some(mut prior) = read_result(results_dir, id) else {
        return Ok(None);
    };
    if reusable(Some(&prior), t) {
        return Ok(Some(prior));
    }
    if prior.get("ok").and_then(Value::as_bool) == Some(true) {
        let row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "event": "cache-miss", "id": id });
        append_run_log(results_dir, &row).map_err(|e| e.to_string())?;
        mark_one(results_dir, id, &mut prior)?;
    }
    Ok(None)
}

/// Whether a tree is still there. One that cannot be checked is reported, not dropped.
fn on_disk(path: &str) -> bool {
    Path::new(path).try_exists().unwrap_or(true)
}

/// What a run starts from. Deciding it writes nothing, so a run can still be refused.
pub struct Seed {
    pub results: HashMap<String, Value>,
    pub states: HashMap<String, TaskState>,
    /// Tasks whose stored results, and those of the children they expand to, no longer count.
    pub replaced: HashSet<String>,
    rerun: HashSet<String>,
}

impl Seed {
    /// Mark on disk the results this run replaces. Call it before anything launches.
    pub fn mark(&self, tasks: &[Value], results_dir: &Path) -> Result<(), String> {
        for t in tasks {
            if let Some(id) = t.get("id").and_then(Value::as_str)
                && self.rerun.contains(id)
                && !self.replaced.contains(id)
            {
                reusable_result(results_dir, id, t)?;
            }
        }
        mark_replaced(results_dir, &self.rerun, &self.replaced)
    }
}

/// Seed initial `results` and `states` from cached ok rows, invalidating `--redo` and its
/// full transitive dependent closure (regardless of task declaration order).
///
/// Tasks are decided in dependency order: a `when` whose own inputs are all reused is judged
/// here, before anything below it is seeded. A step that is still false keeps its finished
/// leaves reusable; one that has turned true leaves them to run again.
pub fn seed_initial_states(
    tasks: &[Value],
    results_dir: &Path,
    force: bool,
    redo: &[String],
) -> Seed {
    let guards = unsettled_guards(results_dir, tasks);
    let redo_seeds: HashSet<String> = redo.iter().cloned().collect();
    let mut cold: HashSet<String> = dependents_closure(tasks, &redo_seeds);
    let mut results: HashMap<String, Value> = HashMap::new();
    let mut states: HashMap<String, TaskState> = HashMap::new();
    let mut decided: HashSet<String> = HashSet::new();

    loop {
        let mut progressed = false;
        for t in tasks {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                continue;
            };
            if decided.contains(id) || !deps_of(t).iter().all(|d| decided.contains(d)) {
                continue;
            }
            decided.insert(id.to_string());
            progressed = true;
            let deps_cold = deps_of(t).iter().any(|d| cold.contains(d));
            if !force && !cold.contains(id) && !deps_cold {
                if let Some(prior) = read_result(results_dir, id).filter(|p| reusable(Some(p), t)) {
                    results.insert(id.to_string(), prior);
                    states.insert(id.to_string(), TaskState::Ok);
                    continue;
                }
                if guards.contains(id)
                    && crate::scheduler::steps::eval_when(t, &results).is_ok_and(|pass| !pass)
                {
                    states.insert(id.to_string(), TaskState::Skipped);
                    results.insert(
                        id.to_string(),
                        skipped_result().to_json(id, &TaskState::Skipped),
                    );
                    continue;
                }
            }
            cold.insert(id.to_string());
            states.insert(id.to_string(), TaskState::Pending);
        }
        // An input that is not a task here can never be decided; let it run rather than stall.
        if !progressed {
            for t in tasks {
                if let Some(id) = t.get("id").and_then(Value::as_str)
                    && !decided.contains(id)
                {
                    decided.insert(id.to_string());
                    cold.insert(id.to_string());
                    states.insert(id.to_string(), TaskState::Pending);
                }
            }
            break;
        }
    }
    for id in dependents_closure(tasks, &cold) {
        if states.get(&id).is_some_and(TaskState::is_settled_ok) {
            results.remove(&id);
            states.insert(id, TaskState::Pending);
        }
    }
    let rerun: HashSet<String> =
        states.iter().filter(|(_, s)| **s == TaskState::Pending).map(|(id, _)| id.clone()).collect();
    let asked = if force { rerun.clone() } else { dependents_closure(tasks, &redo_seeds) };
    let replaced = replaced_by(tasks, &rerun, &guards, asked);
    Seed { results, states, replaced, rerun }
}

/// Emit seeded `"ok"` (reused) and `"skipped"` (`when: false`) events into `run.log`
/// after a resumed `run-start` so `runlog` replay and the dashboard preserve prior state
/// instead of showing them as `pending`.
pub fn emit_seeded_run_log(
    tasks: &[Value],
    states: &HashMap<String, TaskState>,
    results: &HashMap<String, Value>,
    results_dir: &Path,
) {
    for t in tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(st) = states.get(id).filter(|s| s.is_settled_ok()) else {
            continue;
        };
        let mut ev = serde_json::Map::new();
        ev.insert("ts".to_string(), json!(clock::ms_to_iso(clock::now_ms())));
        ev.insert("id".to_string(), json!(id));
        ev.insert("state".to_string(), json!(st.as_str()));
        if *st == TaskState::Ok
            && let Some(prior) = results.get(id)
        {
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

/// Finalize a run while `engine.lock` is still held: mark remaining pending tasks stopped,
/// reap stragglers, write `summary.json`, append `run-end`/`run-stop`, render pages, and reclaim.
#[allow(clippy::too_many_arguments)]
pub fn finalize_run(
    plan: &Value,
    tasks: &[Value],
    states: &mut HashMap<String, TaskState>,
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
    home: &Path,
) -> Result<RunPlanSummary, String> {
    if stop_reason.is_some() {
        for t in tasks {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                continue;
            };
            if states.get(id) == Some(&TaskState::Pending) {
                states.insert(id.to_string(), TaskState::FailedStopped);
                let r = TaskRunResult {
                    ok: false,
                    output: "stopped".to_string(),
                    error_code: Some("stopped".to_string()),
                    ..TaskRunResult::default()
                };
                let val = r.to_json(id, &TaskState::FailedStopped);
                // Never a result file: this leaf did not run, and it may hold an earlier attempt's output.
                log_task_state(results_dir, id, &TaskState::FailedStopped, None);
                results.insert(id.to_string(), val);
            }
        }
    }

    let leaf_recs = read_leaf_records(results_dir, hb_ms);
    let reap_warning = if !leaf_recs.records.is_empty() {
        reap_end_of_run(results_dir, &leaf_recs.records, &ReapOptions::default())
            .failure
            .map(|f| fallback_warning(&f.ids, Some(&f.reason)))
    } else {
        None
    };

    let mut summary_tasks = Vec::new();
    let mut worktrees_kept = Vec::new();
    let mut coverage_gaps = Vec::new();
    let mut all_cuts = truncations.to_vec();
    let mut refutations = Vec::new();
    let groups = crate::scheduler::tree_group::TreeGroups::of(tasks);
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
        // One row per shared tree in `worktreesKept`. A tree collected as unchanged is gone
        // from disk, so an earlier member's record of it reports nothing.
        let left_tree = |member: &str| {
            results
                .get(member)
                .and_then(|r| r.get("worktree"))
                .and_then(Value::as_str)
                .is_some_and(on_disk)
        };
        let reports_tree = groups
            .tree_of(id)
            .is_none_or(|name| groups.reporter(name, left_tree) == Some(id));
        if reports_tree
            && let (Some(branch), Some(path)) = (
                row.get("branch").and_then(Value::as_str),
                row.get("worktree").and_then(Value::as_str),
            )
            // An `integrate` step and the leaves after it can share one tree, and one of them
            // may have cleared it away unchanged.
            && on_disk(path)
            && !worktrees_kept.iter().any(|w: &Value| w["path"] == path)
        {
            worktrees_kept.push(json!({ "id": id, "name": id, "branch": branch, "path": path }));
        }
        if let Some(cov) = row.get("coverage").and_then(Value::as_object)
            && cov.get("status").and_then(Value::as_str) != Some("complete")
        {
            let mut gap = cov.clone();
            gap.insert("id".to_string(), json!(id));
            coverage_gaps.push(Value::Object(gap));
        }
        if let Some(c) = row.get("citations") {
            let count = |key: &str| match c.get(key) {
                Some(Value::Array(a)) => a.len() as u64,
                other => other.and_then(Value::as_u64).unwrap_or(0),
            };
            let refuted = count("refuted");
            if refuted > 0 {
                refutations.push(
                    json!({ "id": id, "refuted": refuted, "total": count("checked") + refuted }),
                );
            }
        }
        if let Some(cuts) = row.get("promptTruncations").and_then(Value::as_array) {
            all_cuts.extend(cuts.iter().cloned());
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
    if !all_cuts.is_empty() {
        summary["truncations"] = Value::Array(all_cuts.clone());
    }
    if !coverage_gaps.is_empty() {
        summary["coverageGaps"] = Value::Array(coverage_gaps);
    }
    if !refutations.is_empty() {
        summary["refutations"] = Value::Array(refutations);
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
    // Prices and grading debt change after the run, so they are shown, never stored.
    let mut shown = summary.clone();
    shown["costText"] = json!(crate::run_cost::cost_text(&summary["tasks"], cfg, home));
    if let Some(n) = crate::grade_nudge::run_gradeable(cfg, home, results_dir) {
        shown["gradeable"] = json!(n);
    }
    let mut closing = format_closing(&shown, &results_dir.to_string_lossy());
    for tr in &all_cuts {
        closing = format!("{closing}\n⚠ {}", cut_line(tr));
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
