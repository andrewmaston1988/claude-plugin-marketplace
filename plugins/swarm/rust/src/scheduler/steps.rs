use serde_json::{Map, Value};
use std::collections::HashMap;

use crate::expr::eval::eval_expr;
use crate::scheduler::run_task::TaskRunResult;

pub(super) fn value_of(dep: &Value) -> Value {
    dep.get("outputJson")
        .cloned()
        .unwrap_or_else(|| dep.get("output").cloned().unwrap_or(Value::Null))
}

pub(super) fn build_scope(task: &Value, dep_results: &HashMap<String, Value>) -> Map<String, Value> {
    let mut scope = Map::new();
    let mut deps_map = Map::new();
    if let Some(aliases) = task.get("depAliases").and_then(Value::as_object) {
        for (local, full) in aliases {
            if let Some(full_id) = full.as_str()
                && let Some(res) = dep_results.get(full_id)
            {
                deps_map.insert(local.clone(), value_of(res));
            }
        }
    }
    for (id, res) in dep_results {
        scope.insert(id.clone(), res.clone());
        deps_map.entry(id.clone()).or_insert_with(|| value_of(res));
    }
    scope.insert("deps".to_string(), Value::Object(deps_map));
    scope
}

fn is_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// Evaluate a task's optional `when` guard expression (`src/scheduler/deterministic-steps.mjs`).
/// Supports both object form `{"from": "<id>", "expr": "..."}` (real manifests) and string form.
pub fn eval_when(task: &Value, dep_results: &HashMap<String, Value>) -> Result<bool, String> {
    let Some(when_val) = task.get("when").filter(|v| !v.is_null()) else {
        return Ok(true);
    };
    let mut scope = build_scope(task, dep_results);
    let expr_src = if let Some(s) = when_val.as_str() {
        s
    } else if let Some(obj) = when_val.as_object() {
        if let Some(from) = obj.get("from").and_then(Value::as_str)
            && let Some(dep) = dep_results.get(from)
        {
            let v = dep
                .get("outputJson")
                .cloned()
                .unwrap_or_else(|| dep.get("output").cloned().unwrap_or(Value::Null));
            scope.insert("value".to_string(), v);
        }
        obj.get("expr")
            .and_then(Value::as_str)
            .ok_or_else(|| "when.expr must be a string".to_string())?
    } else {
        return Err("when must be an object or string".to_string());
    };
    let val = eval_expr(expr_src, &scope).map_err(|e| format!("when eval error: {e}"))?;
    Ok(is_truthy(&val))
}

/// Execute a deterministic `compute` step.
pub fn run_compute(task: &Value, dep_results: &HashMap<String, Value>) -> TaskRunResult {
    let Some(expr_src) = task.get("compute").and_then(Value::as_str) else {
        return TaskRunResult {
            ok: false,
            output: "compute expression missing".to_string(),
            model: Some("compute".to_string()),
            error_code: Some("compute".to_string()),
            ..TaskRunResult::default()
        };
    };
    let scope = build_scope(task, dep_results);
    match eval_expr(expr_src, &scope) {
        Ok(val) => {
            let text = match &val {
                Value::String(s) => s.clone(),
                other => crate::json::to_string_js(other),
            };
            TaskRunResult {
                ok: true,
                exit_code: Some(0),
                output: text,
                output_json: Some(val),
                model: Some("compute".to_string()),
                ..TaskRunResult::default()
            }
        }
        Err(e) => TaskRunResult {
            ok: false,
            output: format!("compute failed: {e}"),
            model: Some("compute".to_string()),
            error_code: Some("compute".to_string()),
            ..TaskRunResult::default()
        },
    }
}

/// Execute an `aggregate` step collecting dependency outputs.
/// When `_sinkMap` is set (child-plan parent), emits an object keyed by local sink ID;
/// otherwise emits an array of dependency outputs in order.
pub fn run_aggregate(task: &Value, dep_results: &HashMap<String, Value>) -> TaskRunResult {
    let val = if let Some(sink_map) = task.get("_sinkMap").and_then(Value::as_object) {
        let mut obj = Map::new();
        for (local, full) in sink_map {
            if let Some(full_id) = full.as_str()
                && let Some(r) = dep_results.get(full_id)
            {
                obj.insert(local.clone(), value_of(r));
            }
        }
        Value::Object(obj)
    } else {
        let mut deps: Vec<String> = Vec::new();
        for key in ["after", "dependsOn"] {
            if let Some(arr) = task.get(key).and_then(Value::as_array) {
                for s in arr.iter().filter_map(Value::as_str) {
                    if !deps.iter().any(|x| x == s) {
                        deps.push(s.to_string());
                    }
                }
            }
        }
        let mut items = Vec::new();
        for id in deps {
            if let Some(r) = dep_results.get(&id) {
                items.push(value_of(r));
            }
        }
        Value::Array(items)
    };
    TaskRunResult {
        ok: true,
        exit_code: Some(0),
        output: crate::json::to_string_js(&val),
        output_json: Some(val),
        model: Some("aggregate".to_string()),
        ..TaskRunResult::default()
    }
}
