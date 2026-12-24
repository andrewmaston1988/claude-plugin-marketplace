use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use crate::results::store::{read_result, result_path};
use crate::runlog::{Liveness, run_liveness};
use crate::task_key::{STALE_FIELD, reusable, same_definition};

fn read_preview_result(dir: &Path, id: &str) -> Option<Value> {
    if let Some(prior) = read_result(dir, id) {
        return Some(prior);
    }
    if result_path(dir, id).exists() {
        Some(json!({ "unreadable": true }))
    } else {
        None
    }
}

fn holds_results(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir.join("results")) else {
        return false;
    };
    entries
        .flatten()
        .any(|e| e.file_name().to_string_lossy().ends_with(".json"))
}

fn rerun_reason(prior: Option<&Value>, task: &Value) -> Option<String> {
    let Some(p) = prior else {
        return Some("new".to_string());
    };
    if p.get("unreadable").and_then(Value::as_bool) == Some(true) {
        return Some("unreadable".to_string());
    }
    if reusable(Some(p), task) {
        return None;
    }
    if p.get("ok").and_then(Value::as_bool) != Some(true) {
        Some("previous run failed".to_string())
    } else if p.get(STALE_FIELD).is_some() {
        Some("its last result is out of date".to_string())
    } else {
        Some("definition changed".to_string())
    }
}

fn engine_state(dir: &Path, state: &Liveness) -> &'static str {
    if !dir.join("run.log").exists() {
        return "no run.log";
    }
    if state.stopped_ms.is_some() {
        return "stopped";
    }
    if state.aborted_ms.is_some() {
        return "aborted";
    }
    if state.finished_ms.is_some() {
        return "finished";
    }
    "live engine"
}

fn rerun_reasons(
    results_dir: &Path,
    tasks: &[Value],
    read: &dyn Fn(&Path, &str) -> Option<Value>,
) -> Option<HashMap<String, Option<String>>> {
    if !holds_results(results_dir) {
        return None;
    }
    let mut reason: HashMap<String, Option<String>> = HashMap::new();
    for t in tasks {
        let id = t.get("id").and_then(Value::as_str).unwrap_or("");
        let prior = read(results_dir, id);
        reason.insert(id.to_string(), rerun_reason(prior.as_ref(), t));
    }
    loop {
        let mut changed = false;
        for t in tasks {
            let id = t.get("id").and_then(Value::as_str).unwrap_or("");
            if reason.get(id).and_then(Option::as_ref).is_some() {
                continue;
            }
            if let Some(after) = t.get("after").and_then(Value::as_array) {
                if let Some(dep) = after.iter().filter_map(Value::as_str).find(|d| {
                    reason.get(*d).and_then(Option::as_ref).is_some()
                }) {
                    reason.insert(id.to_string(), Some(format!("depends on {dep}")));
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    Some(reason)
}

/// Port of `rerunIds` (`src/resume-preview.mjs:70-73`).
pub fn rerun_ids(results_dir: &Path, tasks: &[Value]) -> Option<HashSet<String>> {
    let reason = rerun_reasons(results_dir, tasks, &read_preview_result)?;
    Some(
        reason
            .into_iter()
            .filter_map(|(id, why)| why.map(|_| id))
            .collect(),
    )
}

/// Port of `resumePreview` (`src/resume-preview.mjs:75-91`).
pub fn resume_preview(results_dir: &Path, tasks: &[Value], heartbeat_ms: i64) -> Vec<String> {
    resume_preview_with(
        results_dir,
        tasks,
        &read_preview_result,
        &|d| run_liveness(d, heartbeat_ms),
    )
}

pub fn resume_preview_with(
    results_dir: &Path,
    tasks: &[Value],
    read: &dyn Fn(&Path, &str) -> Option<Value>,
    liveness: &dyn Fn(&Path) -> Liveness,
) -> Vec<String> {
    let Some(reason) = rerun_reasons(results_dir, tasks, read) else {
        return Vec::new();
    };
    let rerun: Vec<&Value> = tasks
        .iter()
        .filter(|t| {
            let id = t.get("id").and_then(Value::as_str).unwrap_or("");
            reason.get(id).and_then(Option::as_ref).is_some()
        })
        .collect();
    if rerun.is_empty() {
        return Vec::new();
    }
    let state = engine_state(results_dir, &liveness(results_dir));
    let listed: Vec<String> = rerun
        .iter()
        .map(|t| {
            let id = t.get("id").and_then(Value::as_str).unwrap_or("");
            let why = reason.get(id).and_then(Option::as_deref).unwrap_or("");
            format!("{id} ({why})")
        })
        .collect();
    let mut expanded = Vec::new();
    for t in &rerun {
        let id = t.get("id").and_then(Value::as_str).unwrap_or("");
        if t.get("forEach").is_some_and(|v| !v.is_null()) {
            expanded.push(format!("clones of {id} are checked when they expand"));
        }
        if t.get("childPlan").is_some_and(|v| !v.is_null()) {
            expanded.push(format!("child leaves of {id} are checked when they expand"));
        }
    }
    let tail = if expanded.is_empty() {
        String::new()
    } else {
        format!(" — {}", expanded.join("; "))
    };
    vec![format!(
        "results dir {} holds an earlier run ({state}); on resume these re-execute: {}{tail}",
        results_dir.display(),
        listed.join(", ")
    )]
}

/// Port of `changedFinished` (`src/resume-preview.mjs:96-105`).
pub fn changed_finished(results_dir: &Path, tasks: &[Value]) -> Vec<String> {
    if !holds_results(results_dir) {
        return Vec::new();
    }
    tasks
        .iter()
        .filter_map(|t| {
            let id = t.get("id").and_then(Value::as_str)?;
            let prior = read_preview_result(results_dir, id)?;
            let ok = prior.get("ok").and_then(Value::as_bool) == Some(true);
            let has_key = prior.get("key").is_some_and(|v| !v.is_null());
            // A stale result runs again whatever its definition, so an edit to it loses nothing.
            let stale = prior.get(STALE_FIELD).is_some();
            (ok && has_key && !stale && !same_definition(&prior, t)).then(|| id.to_string())
        })
        .collect()
}

/// Port of `changedFinishedRefusal` (`src/resume-preview.mjs:109-113`).
pub fn changed_finished_refusal(dir: &Path, ids: &[String]) -> String {
    format!(
        "refusing to run: {} finished under a different definition in {}. Put the task back as it was to resume; or ask the finished leaf to correct its answer with `swarm ask`; or give the new definition its own run (rename the manifest or set `resultsDir`).",
        ids.join(", "),
        dir.display()
    )
}
