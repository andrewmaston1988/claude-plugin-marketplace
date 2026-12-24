//! Turning a `forEach` or a child plan into concrete tasks.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::expr::eval::eval_expr;
use crate::leaf_ids::{child_id, clone_id};
use crate::scheduler::steps::{build_scope, value_of};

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
