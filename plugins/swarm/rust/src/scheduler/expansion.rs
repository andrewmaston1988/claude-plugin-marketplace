//! Turning a `forEach` or child-plan task into real tasks once its inputs are known.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{Map, Value, json};

use crate::clock;
use crate::contracts::identity_of;
use crate::inline_steps::InlineKind;
use crate::results::log::append_run_log;
use crate::results::store::write_result;
use crate::scheduler::closing::{deps_of, emit_skipped_run_log, log_task_state, reusable_result};
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::steps::{expand_child_plan, expand_for_each};
use crate::task_key::{dependents_closure, task_key};

/// What the run was asked to do again: an expanded child follows its parent.
pub struct ReusePolicy {
    pub force: bool,
    pub redone: HashSet<String>,
}

impl ReusePolicy {
    pub fn new(tasks: &[Value], force: bool, redo: &[String]) -> Self {
        Self { force, redone: dependents_closure(tasks, &redo.iter().cloned().collect()) }
    }
}

fn identity_fields(task: &Value) -> Map<String, Value> {
    let who = identity_of(task);
    let mut m = Map::new();
    let runner = task.get("runner").and_then(Value::as_str).map(str::to_string);
    for (k, v) in [("model", who.model), ("provider", who.provider), ("runner", runner)] {
        if let Some(v) = v {
            m.insert(k.to_string(), json!(v));
        }
    }
    m
}

/// `status`, `wait` and the dashboard learn that the children exist only from this row.
fn expansion_row(kind: InlineKind, id: &str, t: &Value, children: &[Value], total: usize) -> Value {
    let mut row = identity_fields(t);
    row.insert("ts".to_string(), json!(clock::ms_to_iso(clock::now_ms())));
    row.insert("id".to_string(), json!(id));
    if kind == InlineKind::ForEach {
        row.insert("event".to_string(), json!("expand"));
        row.insert("clones".to_string(), json!(children.len()));
        if total > children.len() {
            row.insert("truncated".to_string(), json!(true));
            row.insert("total".to_string(), json!(total));
        }
    } else {
        let listed: Vec<Value> = children
            .iter()
            .map(|c| {
                let mut m = identity_fields(c);
                m.insert("id".to_string(), c["id"].clone());
                Value::Object(m)
            })
            .collect();
        row.insert("event".to_string(), json!("expand-manifest"));
        row.insert("children".to_string(), Value::Array(listed));
    }
    Value::Object(row)
}

/// Mark the children whose earlier ok result still stands, and record the reuse.
fn reuse_children(
    parent: &Value,
    children: &[Value],
    policy: &ReusePolicy,
    results_dir: &Path,
    results: &mut HashMap<String, Value>,
    states: &mut HashMap<String, String>,
) -> Result<(), String> {
    let parent_id = parent.get("id").and_then(Value::as_str).unwrap_or("");
    // A child can name an upstream result only by template, which its key does not see, so one
    // that ran in this run makes every child stale.
    let input_changed = deps_of(parent).iter().any(|d| states.get(d).is_some_and(|s| s == "ok"));
    if policy.force || policy.redone.contains(parent_id) || input_changed {
        return Ok(());
    }
    let mut stale: HashSet<String> = HashSet::new();
    let mut kept: Vec<(String, Value)> = Vec::new();
    for c in children {
        let Some(id) = c.get("id").and_then(Value::as_str) else {
            continue;
        };
        match reusable_result(results_dir, id, c)? {
            Some(prior) => kept.push((id.to_string(), prior)),
            None => {
                stale.insert(id.to_string());
            }
        }
    }
    let stale = dependents_closure(children, &stale);
    for (id, prior) in kept.into_iter().filter(|(id, _)| !stale.contains(id)) {
        states.insert(id.clone(), "skipped".to_string());
        results.insert(id, prior);
    }
    emit_skipped_run_log(children, states, results, results_dir);
    Ok(())
}

/// Expand a `forEach` or `childPlan` task and morph the parent into a waiting aggregate while
/// preserving its original definition key (`_originalKey`). `Err(msg)` is a claim or write
/// failure, never a bad expansion: that fails only the task.
#[allow(clippy::too_many_arguments)]
pub fn apply_expansion(
    kind: InlineKind,
    id: &str,
    t: &Value,
    policy: &ReusePolicy,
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
            let total = trunc.map_or(children.len(), |(_, total)| total);
            (ids, None, children, total)
        }),
        InlineKind::Manifest => expand_child_plan(t).map(|(sink_map, children)| {
            let ids: Vec<String> = children
                .iter()
                .filter_map(|c| c.get("id").and_then(Value::as_str).map(str::to_string))
                .collect();
            let total = children.len();
            (ids, Some(sink_map), children, total)
        }),
        _ => return Ok(()),
    };
    match outcome {
        Ok((child_ids, sink_map, children, total)) => {
            if total > children.len() {
                truncations.push(json!({ "kind": "forEach", "id": id, "kept": children.len(), "total": total }));
            }
            append_run_log(results_dir, &expansion_row(kind, id, t, &children, total)).map_err(|e| e.to_string())?;
            reuse_children(t, &children, policy, results_dir, results, states)?;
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
            log_task_state(results_dir, id, "failed", Some(&r));
            results.insert(id.to_string(), val);
            states.insert(id.to_string(), "failed".to_string());
        }
    }
    Ok(())
}
