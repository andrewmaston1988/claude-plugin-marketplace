use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;

use crate::expr::eval::eval_expr;
use crate::leaf_ids::clone_id;
use crate::run_bases::base_for;
use crate::scheduler::run_task::TaskRunResult;
use crate::worktree::integrate;

fn build_scope(dep_results: &HashMap<String, Value>) -> Map<String, Value> {
    let mut scope = Map::new();
    for (id, res) in dep_results {
        scope.insert(id.clone(), res.clone());
    }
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
    let mut scope = build_scope(dep_results);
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
    let scope = build_scope(dep_results);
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
pub fn run_aggregate(task: &Value, dep_results: &HashMap<String, Value>) -> TaskRunResult {
    let deps: Vec<String> = task
        .get("dependsOn")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let mut items = Vec::new();
    for id in deps {
        if let Some(r) = dep_results.get(&id) {
            items.push(r.get("outputJson").cloned().unwrap_or_else(|| {
                r.get("output").cloned().unwrap_or(Value::Null)
            }));
        }
    }
    let val = Value::Array(items);
    TaskRunResult {
        ok: true,
        exit_code: Some(0),
        output: crate::json::to_string_js(&val),
        output_json: Some(val),
        model: Some("aggregate".to_string()),
        ..TaskRunResult::default()
    }
}

/// Expand a `forEach` task into concrete clone tasks.
pub fn expand_for_each(
    task: &Value,
    dep_results: &HashMap<String, Value>,
) -> Result<(TaskRunResult, Vec<Value>), String> {
    let id = task.get("id").and_then(Value::as_str).unwrap_or("forEach");
    let expr_src = task
        .get("forEach")
        .and_then(Value::as_str)
        .ok_or_else(|| "forEach expression missing".to_string())?;
    let scope = build_scope(dep_results);
    let val = eval_expr(expr_src, &scope)?;
    let items = val
        .as_array()
        .ok_or_else(|| "forEach expression must evaluate to an array".to_string())?;
    let max_items = task
        .get("maxItems")
        .and_then(Value::as_u64)
        .unwrap_or(50) as usize;
    if items.len() > max_items {
        return Err(format!(
            "forEach produced {} items, exceeding maxItems ({max_items})",
            items.len()
        ));
    }

    let mut clones = Vec::with_capacity(items.len());
    let mut clone_ids = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let cid = clone_id(id, idx);
        clone_ids.push(cid.clone());
        let mut cloned = task.as_object().cloned().unwrap_or_default();
        cloned.remove("forEach");
        cloned.remove("maxItems");
        cloned.insert("id".to_string(), json!(cid));
        let item_str = match item {
            Value::String(s) => s.clone(),
            other => crate::json::to_string_js(other),
        };
        if let Some(p) = cloned.get("prompt").and_then(Value::as_str).map(str::to_string) {
            cloned.insert(
                "prompt".to_string(),
                json!(p.replace("{{item}}", &item_str).replace("{{index}}", &idx.to_string())),
            );
        }
        clones.push(Value::Object(cloned));
    }
    let summary_json = json!({ "clones": clone_ids });
    let res = TaskRunResult {
        ok: true,
        exit_code: Some(0),
        output: crate::json::to_string_js(&summary_json),
        output_json: Some(summary_json),
        model: Some("forEach".to_string()),
        ..TaskRunResult::default()
    };
    Ok((res, clones))
}

/// Execute an `integrate` step merging source branches into `integrate.into`.
pub fn run_integrate(
    task: &Value,
    dep_results: &HashMap<String, Value>,
    bases: &HashMap<String, String>,
    cfg: &Value,
    results_dir: &Path,
    dispatch_cwd: &Path,
) -> TaskRunResult {
    let Some(spec) = task.get("integrate").and_then(Value::as_object) else {
        return TaskRunResult {
            ok: false,
            output: "integrate spec missing".to_string(),
            model: Some("integrate".to_string()),
            error_code: Some("integrate".to_string()),
            ..TaskRunResult::default()
        };
    };
    let repo = task
        .get("originalCwd")
        .and_then(Value::as_str)
        .map(Path::new)
        .unwrap_or(dispatch_cwd);
    let base_sha = match base_for(bases, repo, Some(results_dir)) {
        Ok(Some(sha)) => sha,
        Ok(None) => {
            return TaskRunResult {
                ok: false,
                output: "integrate requires a git repository".to_string(),
                model: Some("integrate".to_string()),
                error_code: Some("integrate".to_string()),
                ..TaskRunResult::default()
            };
        }
        Err(e) => {
            return TaskRunResult {
                ok: false,
                output: e,
                model: Some("integrate".to_string()),
                error_code: Some("integrate".to_string()),
                ..TaskRunResult::default()
            };
        }
    };
    let into_name = spec
        .get("into")
        .and_then(Value::as_str)
        .unwrap_or("integrated");
    let into_branch = format!("{}{into_name}", crate::config::worktree_branch_prefix(Some(cfg)));
    let into_tree = results_dir.join("trees").join(into_name);

    let mut sources = Vec::new();
    if let Some(from) = spec.get("from").and_then(Value::as_array) {
        for f in from.iter().filter_map(Value::as_str) {
            if let Some(branch) = dep_results
                .get(f)
                .and_then(|r| r.get("branch"))
                .and_then(Value::as_str)
            {
                sources.push(branch.to_string());
            } else {
                sources.push(f.to_string());
            }
        }
    }

    match integrate(repo, &into_tree, &into_branch, &base_sha, &sources) {
        Ok(out) => {
            let mut m = Map::new();
            m.insert("branch".to_string(), json!(out.branch));
            m.insert("merged".to_string(), json!(out.merged));
            m.insert("conflicts".to_string(), json!(out.conflicts));
            let val = Value::Object(m);
            let ok = out.conflicts.is_empty();
            TaskRunResult {
                ok,
                exit_code: Some(if ok { 0 } else { 1 }),
                output: crate::json::to_string_js(&val),
                output_json: Some(val),
                model: Some("integrate".to_string()),
                branch: Some(out.branch),
                worktree: Some(out.path.to_string_lossy().into_owned()),
                error_code: (!ok).then(|| "merge-conflict".to_string()),
                ..TaskRunResult::default()
            }
        }
        Err(e) => TaskRunResult {
            ok: false,
            output: e,
            model: Some("integrate".to_string()),
            error_code: Some("integrate".to_string()),
            ..TaskRunResult::default()
        },
    }
}
