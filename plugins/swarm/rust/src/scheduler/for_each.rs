//! Turning a `forEach` or a child plan into concrete tasks.

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use crate::expr::eval::eval_expr;
use crate::leaf_ids::{child_id, clone_id};
use crate::scheduler::reask::ITEM_OPEN_TOKEN;
use crate::scheduler::steps::{build_scope, value_of};

/// Clones a fan-out makes at most when it names no `maxItems`.
const DEFAULT_MAX_ITEMS: u64 = 50;

fn escape_item(text: &str) -> String {
    text.replace("{{", &format!("{{{{{ITEM_OPEN_TOKEN}}}}}"))
}

/// The text one `{{item…}}` token stands for, or `None` when it is not an item token.
fn item_token(token: &str, item: &Value, index: usize) -> Option<String> {
    if token == "index" {
        return Some(index.to_string());
    }
    let expr = token.strip_prefix("item")?;
    if !expr.is_empty() && !expr.starts_with('.') {
        return None;
    }
    let null = Value::Null;
    let mut cur = item;
    if !expr.is_empty() {
        for seg in expr[1..].split('.') {
            cur = match cur {
                Value::Object(m) => m.get(seg).unwrap_or(&null),
                _ => &null,
            };
        }
    }
    Some(match cur {
        Value::Null => String::new(),
        Value::String(s) => escape_item(s),
        other => escape_item(&crate::json::to_string_js(other)),
    })
}

/// Splice one item's `{{item}}`, `{{item.field}}` and `{{index}}` into a prompt. Text taken
/// from the item is data: any `{{` in it is escaped so the launch-time pass leaves it alone.
fn substitute_items(prompt: &str, item: &Value, index: usize) -> String {
    let mut out = String::with_capacity(prompt.len());
    let mut rest = prompt;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after = &rest[open + 2..];
        let Some(close) = after.find("}}") else {
            out.push_str(&rest[open..]);
            return out;
        };
        let token = &after[..close];
        match item_token(token, item, index) {
            Some(text) => out.push_str(&text),
            None => {
                out.push_str("{{");
                out.push_str(token);
                out.push_str("}}");
            }
        }
        rest = &after[close + 2..];
    }
    out.push_str(rest);
    out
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
            .unwrap_or(DEFAULT_MAX_ITEMS) as usize;
        (sel, cap)
    } else if let Some(expr_src) = fe.as_str() {
        let scope = build_scope(task, dep_results);
        let v = eval_expr(expr_src, &scope)?;
        let cap = task.get("maxItems").and_then(Value::as_u64).unwrap_or(DEFAULT_MAX_ITEMS) as usize;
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
        if let Some(p) = cloned.get("prompt").and_then(Value::as_str).map(str::to_string) {
            cloned.insert("prompt".to_string(), json!(substitute_items(&p, item, idx)));
        }
        clones.push(Value::Object(cloned));
    }
    Ok((clone_ids, clones, truncated))
}

/// Rewrite child-local references in a prompt or a `mustRead` entry to their spliced ids.
fn remap_refs(text: &str, id_map: &HashMap<String, String>) -> String {
    let mut out = text.to_string();
    for (local, full) in id_map {
        out = out.replace(&format!("{{{{result:{local}}}}}"), &format!("{{{{result:{full}}}}}"));
        out = out.replace(
            &format!("{{{{resultPath:{local}}}}}"),
            &format!("{{{{resultPath:{full}}}}}"),
        );
        out = out.replace(&format!("{{{{dep.{local}."), &format!("{{{{dep.{full}."));
    }
    out
}

fn remap_must_read(entries: &[Value], id_map: &HashMap<String, String>) -> Vec<Value> {
    entries
        .iter()
        .map(|entry| match entry {
            Value::String(s) => Value::String(remap_refs(s, id_map)),
            Value::Object(map) => {
                let mut next = map.clone();
                for key in ["path", "index"] {
                    if let Some(Value::String(s)) = next.get(key) {
                        next.insert(key.to_string(), Value::String(remap_refs(s, id_map)));
                    }
                }
                Value::Object(next)
            }
            other => other.clone(),
        })
        .collect()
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
        if let Some(p) = obj.get("prompt").and_then(Value::as_str).map(str::to_string) {
            obj.insert("prompt".to_string(), json!(remap_refs(&p, &id_map)));
        }
        // A child's `mustRead` names a sibling's result by its local id; the check reads the
        // spliced id, so the reference must be rewritten in the entry as well as the prompt.
        if let Some(entries) = obj.get("mustRead").and_then(Value::as_array).cloned() {
            obj.insert("mustRead".to_string(), Value::Array(remap_must_read(&entries, &id_map)));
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
