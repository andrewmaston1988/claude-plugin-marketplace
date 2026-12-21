use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;

use crate::expr::eval::eval_expr;
use crate::leaf_ids::{child_id, clone_id};
use crate::run_bases::base_for;
use crate::scheduler::run_task::TaskRunResult;
use crate::worktree::integrate;

fn value_of(dep: &Value) -> Value {
    dep.get("outputJson")
        .cloned()
        .unwrap_or_else(|| dep.get("output").cloned().unwrap_or(Value::Null))
}

fn dig_path(val: &Value, path: Option<&str>) -> Value {
    let Some(p) = path.filter(|s| !s.is_empty()) else {
        return val.clone();
    };
    let mut cur = val;
    for seg in p.split('.') {
        match cur {
            Value::Object(m) => match m.get(seg) {
                Some(v) => cur = v,
                None => return Value::Null,
            },
            Value::Array(a) => match seg.parse::<usize>().ok().and_then(|i| a.get(i)) {
                Some(v) => cur = v,
                None => return Value::Null,
            },
            _ => return Value::Null,
        }
    }
    cur.clone()
}

fn build_scope(task: &Value, dep_results: &HashMap<String, Value>) -> Map<String, Value> {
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

/// Expand a `forEach` task into concrete clone tasks and return `(clone_ids, clones, truncation)`.
/// Supports both normalized object form `{ from, path?, maxItems? }` and string expr form.
pub fn expand_for_each(
    task: &Value,
    dep_results: &HashMap<String, Value>,
) -> Result<(Vec<String>, Vec<Value>, Option<(usize, usize)>), String> {
    let id = task.get("id").and_then(Value::as_str).unwrap_or("forEach");
    let fe = task
        .get("forEach")
        .filter(|v| !v.is_null())
        .ok_or_else(|| "forEach spec missing".to_string())?;
    let (val, max_items) = if let Some(obj) = fe.as_object() {
        let from = obj
            .get("from")
            .and_then(Value::as_str)
            .ok_or_else(|| "forEach.from missing".to_string())?;
        let src = dep_results
            .get(from)
            .map(value_of)
            .unwrap_or(Value::Null);
        let sel = dig_path(&src, obj.get("path").and_then(Value::as_str));
        let cap = obj
            .get("maxItems")
            .or_else(|| task.get("maxItems"))
            .and_then(Value::as_u64)
            .unwrap_or(50) as usize;
        (sel, cap)
    } else if let Some(expr_src) = fe.as_str() {
        let scope = build_scope(task, dep_results);
        let v = eval_expr(expr_src, &scope)?;
        let cap = task.get("maxItems").and_then(Value::as_u64).unwrap_or(50) as usize;
        (v, cap)
    } else {
        return Err("forEach must be an object or expression string".to_string());
    };
    let items = val
        .as_array()
        .ok_or_else(|| "forEach expression must evaluate to an array".to_string())?;
    let bounded = &items[..items.len().min(max_items)];
    let truncated = (items.len() > bounded.len()).then_some((bounded.len(), items.len()));

    let mut clones = Vec::with_capacity(bounded.len());
    let mut clone_ids = Vec::with_capacity(bounded.len());
    for (idx, item) in bounded.iter().enumerate() {
        let cid = clone_id(id, idx);
        clone_ids.push(cid.clone());
        let mut cloned = task.as_object().cloned().unwrap_or_default();
        cloned.remove("forEach");
        cloned.remove("maxItems");
        cloned.insert("id".to_string(), json!(cid));
        if let Some(wt) = cloned
            .get("worktreeName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        {
            cloned.insert("worktreeName".to_string(), json!(format!("{wt}-{idx}")));
        }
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
    Ok((clone_ids, clones, truncated))
}

/// Splice a `childPlan` / `manifest` task into namespaced child tasks using `child_id` (`parent~child`),
/// remapping child-local references and worktree names, and returning `(sink_map, children)`.
pub fn expand_child_plan(task: &Value) -> Result<(Map<String, Value>, Vec<Value>), String> {
    let parent_id = task.get("id").and_then(Value::as_str).unwrap_or("child");
    let child_plan = task
        .get("childPlan")
        .or_else(|| task.get("manifest"))
        .and_then(Value::as_object)
        .ok_or_else(|| "childPlan object missing".to_string())?;
    let raw_tasks = child_plan
        .get("tasks")
        .and_then(Value::as_array)
        .ok_or_else(|| "childPlan.tasks missing".to_string())?;
    let parent_after: Vec<String> = task
        .get("after")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();

    let mut id_map: HashMap<String, String> = HashMap::new();
    let mut referenced_locals: std::collections::HashSet<String> = std::collections::HashSet::new();
    for ct in raw_tasks {
        if let Some(cid) = ct.get("id").and_then(Value::as_str) {
            id_map.insert(cid.to_string(), child_id(parent_id, cid));
        }
        if let Some(arr) = ct.get("after").and_then(Value::as_array) {
            for d in arr.iter().filter_map(Value::as_str) {
                referenced_locals.insert(d.to_string());
            }
        }
    }

    let mut children = Vec::with_capacity(raw_tasks.len());
    let mut sink_map = Map::new();
    for ct in raw_tasks {
        let Some(cid) = ct.get("id").and_then(Value::as_str) else {
            continue;
        };
        let full_id = id_map[cid].clone();
        if !referenced_locals.contains(cid) {
            sink_map.insert(cid.to_string(), json!(full_id));
        }
        let mut obj = ct.as_object().cloned().unwrap_or_default();
        obj.insert("id".to_string(), json!(full_id));
        if let Some(wt) = obj
            .get("worktreeName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
        {
            obj.insert("worktreeName".to_string(), json!(child_id(parent_id, &wt)));
        }
        if let Some(mut p) = obj.get("prompt").and_then(Value::as_str).map(str::to_string) {
            for (local, full) in &id_map {
                p = p.replace(&format!("{{{{result:{local}}}}}"), &format!("{{{{result:{full}}}}}"));
                p = p.replace(&format!("{{{{resultPath:{local}}}}}"), &format!("{{{{resultPath:{full}}}}}"));
                p = p.replace(&format!("{{{{dep.{local}."), &format!("{{{{dep.{full}."));
            }
            obj.insert("prompt".to_string(), json!(p));
        }
        if let Some(w) = obj.get_mut("when").and_then(Value::as_object_mut)
            && let Some(from) = w.get("from").and_then(Value::as_str).map(str::to_string)
            && let Some(mapped) = id_map.get(&from)
        {
            w.insert("from".to_string(), json!(mapped));
        }
        if let Some(fe) = obj.get_mut("forEach").and_then(Value::as_object_mut)
            && let Some(from) = fe.get("from").and_then(Value::as_str).map(str::to_string)
            && let Some(mapped) = id_map.get(&from)
        {
            fe.insert("from".to_string(), json!(mapped));
        }

        let mut aliases = Map::new();
        let mut new_after = Vec::new();
        if let Some(arr) = ct.get("after").and_then(Value::as_array) {
            for d in arr.iter().filter_map(Value::as_str) {
                if let Some(mapped) = id_map.get(d) {
                    new_after.push(json!(mapped));
                    aliases.insert(d.to_string(), json!(mapped));
                } else {
                    new_after.push(json!(d));
                    aliases.insert(d.to_string(), json!(d));
                }
            }
        }
        if new_after.is_empty() {
            for pa in &parent_after {
                new_after.push(json!(pa));
            }
        }
        obj.insert("after".to_string(), Value::Array(new_after));
        if !aliases.is_empty() {
            obj.insert("depAliases".to_string(), Value::Object(aliases));
        }
        children.push(Value::Object(obj));
    }
    Ok((sink_map, children))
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
    let home = crate::paths::home().unwrap_or_default();
    let tree_root = crate::tree_records::tree_root_for(Some(cfg), &home);
    let into_tree = crate::tree_records::tree_dir_for(results_dir, into_name, &tree_root);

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
            let _ = crate::tree_records::write_tree_record(
                results_dir,
                into_name,
                &out.path,
                &out.branch,
                repo,
            );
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
