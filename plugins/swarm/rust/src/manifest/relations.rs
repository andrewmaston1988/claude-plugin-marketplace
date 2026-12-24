use serde_json::Value;
use std::collections::{HashMap, HashSet};

use super::task_policy::resolve_worktree_name;
use super::worktree_groups::as_pos_int;
pub use super::worktree_groups::validate_worktree_groups;
use crate::expr::{collect_dep_refs, collect_idents, parse_expr};
use crate::json::to_string_js;
use crate::schema::validate_schema_shape;

/// Extract all `{{(result|resultPath):<id>}}` matches as `(whole, kind, id)`.
pub fn find_template_refs(s: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if bytes[i] == b'{' && bytes[i + 1] == b'{' {
            if let Some(close_rel) = s[i + 2..].find("}}") {
                let inner = &s[i + 2..i + 2 + close_rel];
                if let Some((kind, id)) = inner.split_once(':') {
                    if (kind == "result" || kind == "resultPath")
                        && !id.is_empty()
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'~' | b'[' | b']'))
                    {
                        out.push((
                            s[i..i + 2 + close_rel + 2].to_string(),
                            kind.to_string(),
                            id.to_string(),
                        ));
                    }
                }
                i += 2 + close_rel + 2;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// True if `s` contains `{{item}}`, `{{item.foo}}`, or `{{index}}`.
pub fn has_item_template(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if bytes[i] == b'{' && bytes[i + 1] == b'{' {
            if let Some(close_rel) = s[i + 2..].find("}}") {
                let inner = &s[i + 2..i + 2 + close_rel];
                if inner == "index"
                    || inner == "item"
                    || (inner.starts_with("item.") && !inner.contains('}'))
                {
                    return true;
                }
                i += 2 + close_rel + 2;
                continue;
            }
        }
        i += 1;
    }
    false
}

/// Port of `detectCycle` (`src/manifest-relations.mjs:14-37`).
pub fn detect_cycle(tasks: &[Value]) -> Option<Vec<String>> {
    let by_id: HashMap<&str, &Value> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(|id| (id, t)))
        .collect();
    let mut state: HashMap<&str, u8> = HashMap::new(); // 0 visiting, 1 done
    let mut stack: Vec<String> = Vec::new();

    fn visit<'a>(
        id: &'a str,
        by_id: &HashMap<&'a str, &'a Value>,
        state: &mut HashMap<&'a str, u8>,
        stack: &mut Vec<String>,
    ) -> Option<Vec<String>> {
        if state.get(id) == Some(&1) {
            return None;
        }
        if state.get(id) == Some(&0) {
            let mut cyc = stack.clone();
            cyc.push(id.to_string());
            return Some(cyc);
        }
        state.insert(id, 0);
        stack.push(id.to_string());
        if let Some(after) = by_id
            .get(id)
            .and_then(|t| t.get("after"))
            .and_then(Value::as_array)
        {
            for dep in after.iter().filter_map(Value::as_str) {
                if !by_id.contains_key(dep) {
                    continue;
                }
                if let Some(cyc) = visit(dep, by_id, state, stack) {
                    return Some(cyc);
                }
            }
        }
        stack.pop();
        state.insert(id, 1);
        None
    }

    for t in tasks {
        if let Some(id) = t.get("id").and_then(Value::as_str) {
            if let Some(cyc) = visit(id, &by_id, &mut state, &mut stack) {
                return Some(cyc);
            }
        }
    }
    None
}

/// Port of `makeReaches` (`src/manifest-relations.mjs:43-53`).
pub fn reaches(tasks: &[Value], from_id: &str, to_id: &str) -> bool {
    reaches_in(&tasks_by_id(tasks), from_id, to_id)
}

pub fn tasks_by_id(tasks: &[Value]) -> HashMap<&str, &Value> {
    tasks.iter().filter_map(|t| t.get("id").and_then(Value::as_str).map(|id| (id, t))).collect()
}

/// `reaches` for a caller that asks about many pairs of the same tasks.
pub fn reaches_in<'a>(by_id: &HashMap<&'a str, &'a Value>, from_id: &'a str, to_id: &str) -> bool {
    let mut seen: HashSet<&str> = HashSet::new();
    fn dfs<'a>(
        cur: &'a str,
        target: &str,
        by_id: &HashMap<&'a str, &'a Value>,
        seen: &mut HashSet<&'a str>,
    ) -> bool {
        if cur == target {
            return true;
        }
        if !seen.insert(cur) {
            return false;
        }
        by_id
            .get(cur)
            .and_then(|t| t.get("after"))
            .and_then(Value::as_array)
            .is_some_and(|after| {
                after
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|a| dfs(a, target, by_id, seen))
            })
    }
    dfs(from_id, to_id, by_id, &mut seen)
}

/// Port of `validateTaskRelations` (`src/manifest-relations.mjs:137-302`).
pub fn validate_task_relations(
    raw_tasks: &[Value],
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
    item_allowed: bool,
    runner_can_edit: Option<&dyn Fn(&Value) -> Option<bool>>,
) {
    let ids: HashSet<&str> = raw_tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .collect();

    for t in raw_tasks {
        let l = label(t);
        let tid = t.get("id").and_then(Value::as_str).unwrap_or("");
        if let Some(after_val) = t.get("after") {
            if !after_val.is_array() {
                errors.push(format!("{l}: after must be an array of task ids"));
                continue;
            }
        }
        let after_list: Vec<&str> = t
            .get("after")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for &dep in &after_list {
            if !ids.contains(dep) {
                errors.push(format!("{l}: unknown dependency '{dep}' in after"));
            }
            if dep == tid {
                errors.push(format!("{l}: cannot depend on itself"));
            }
        }
        let deps: HashSet<&str> = after_list.into_iter().collect();
        let prompt = t.get("prompt").and_then(Value::as_str).unwrap_or("");
        for (_, kind, target) in find_template_refs(prompt) {
            if !deps.contains(target.as_str()) {
                errors.push(format!(
                    "{l}: template {{{{{kind}:{target}}}}} references '{target}' which is not a declared dependency in after"
                ));
            }
        }
        if t.get("forEach").is_none() && !item_allowed && has_item_template(prompt) {
            errors.push(format!(
                "{l}: {{{{item}}}}/{{{{index}}}} placeholders are only substituted in forEach tasks — add a forEach block or remove them"
            ));
        }

        if let Some(when) = t.get("when") {
            let Some(wobj) = when.as_object() else {
                errors.push(format!(
                    "{l}: when must be an object — e.g. \"when\": {{\"from\": \"scan\", \"expr\": \"length(value) > 0\"}}"
                ));
                continue;
            };
            for k in wobj.keys() {
                if k != "from" && k != "expr" {
                    errors.push(format!(
                        "{l}: unknown key '{k}' in when — the shape is {{\"from\": \"<dep id>\", \"expr\": \"<expression over value>\"}}"
                    ));
                }
            }
            match wobj.get("from").and_then(Value::as_str) {
                None | Some("") => errors.push(format!(
                    "{l}: when.from is required — the dependency whose output gates this task; e.g. \"when\": {{\"from\": \"scan\", \"expr\": \"length(value) > 0\"}}"
                )),
                Some(from) if !deps.contains(from) => errors.push(format!(
                    "{l}: when.from '{from}' must be a declared dependency — add '{from}' to after"
                )),
                _ => {}
            }
            match wobj.get("expr").and_then(Value::as_str) {
                None | Some("") => errors.push(format!(
                    "{l}: when.expr is required — a boolean expression over value; e.g. \"expr\": \"length(value) > 0\""
                )),
                Some(expr_src) => match parse_expr(expr_src) {
                    Ok(_) => {
                        if let Ok(idents) = collect_idents(expr_src) {
                            for name in idents {
                                if name == "deps" {
                                    errors.push(format!(
                                        "{l}: a when expression reads only 'value' (the output of when.from) — deps[...] is available in compute expressions"
                                    ));
                                } else if name != "value" && name != "item" {
                                    errors.push(format!(
                                        "{l}: unknown identifier '{name}' in when.expr — available: value (the output of when.from), item (inside predicates)"
                                    ));
                                }
                            }
                        }
                    }
                    Err(e) => errors.push(format!("{l}: when.expr — {e}")),
                },
            }
        }

        if let Some(fe) = t.get("forEach").filter(|_| t.get("compute").is_none()) {
            if let Some(fobj) = fe.as_object() {
                for k in fobj.keys() {
                    if k != "from" && k != "path" && k != "maxItems" {
                        errors.push(format!(
                            "{l}: unknown key '{k}' in forEach — the shape is {{\"from\": \"<dep id>\", \"path\": \"<field of its JSON, '' for the value itself>\", \"maxItems\": <cap>}}"
                        ));
                    }
                }
                match fobj.get("from").and_then(Value::as_str) {
                    None | Some("") => errors.push(format!(
                        "{l}: forEach.from is required — the dependency whose JSON array this task maps over"
                    )),
                    Some(from) if !deps.contains(from) => errors.push(format!(
                        "{l}: forEach.from '{from}' must be a declared dependency — add '{from}' to after"
                    )),
                    _ => {}
                }
                match fobj.get("maxItems") {
                    None => errors.push(format!(
                        "{l}: forEach.maxItems is required — the cap IS the run's approval (the preview must show a worst-case leaf count); e.g. \"forEach\": {{\"from\": \"dedupe\", \"maxItems\": 30}}"
                    )),
                    Some(v) if as_pos_int(v).is_none() => errors.push(format!(
                        "{l}: forEach.maxItems must be a positive integer (got {})",
                        to_string_js(v)
                    )),
                    _ => {}
                }
                if let Some(p) = fobj.get("path") {
                    if !p.is_string() {
                        errors.push(format!(
                            "{l}: forEach.path must be a string field path into the source JSON ('' selects the value itself)"
                        ));
                    }
                }
            } else {
                errors.push(format!(
                    "{l}: forEach must be an object — e.g. \"forEach\": {{\"from\": \"dedupe\", \"path\": \"sites\", \"maxItems\": 30}}"
                ));
            }
        }

        if let Some(comp) = t.get("compute").filter(|_| t.get("manifest").is_none()) {
            match comp.as_str() {
                None | Some("") => errors.push(format!(
                    "{l}: compute must be a string expression — e.g. \"compute\": \"unique_by(deps['scan'].sites, 'file')\""
                )),
                Some(src) => match parse_expr(src) {
                    Ok(_) => {
                        if let Ok(dr) = collect_dep_refs(src) {
                            if dr.dynamic {
                                errors.push(format!(
                                    "{l}: deps must be accessed with a literal task id like deps['scan'] — computed keys can't be checked at validate time"
                                ));
                            }
                            for r in dr.refs {
                                if !deps.contains(r.as_str()) {
                                    errors.push(format!(
                                        "{l}: compute reads deps['{r}'] but '{r}' is not a declared dependency — add it to after"
                                    ));
                                }
                            }
                        }
                        if let Ok(idents) = collect_idents(src) {
                            for name in idents {
                                if name == "value" {
                                    errors.push(format!(
                                        "{l}: 'value' is not available in compute — read dependencies via deps['id'] ('value' is the when-gate input)"
                                    ));
                                } else if name != "deps" && name != "item" {
                                    errors.push(format!(
                                        "{l}: unknown identifier '{name}' in compute — available: deps['id'] and item (inside predicates)"
                                    ));
                                }
                            }
                        }
                    }
                    Err(e) => errors.push(format!("{l}: compute — {e}")),
                },
            }
        }

        if let Some(ret) = t.get("returns").filter(|_| t.get("manifest").is_none()) {
            if t.get("compute").is_some() {
                errors.push(format!(
                    "{l}: compute output is engine-deterministic — put 'returns' on the leaf task that produces the data"
                ));
            } else {
                for e in validate_schema_shape(ret, "returns") {
                    errors.push(format!("{l}: {e}"));
                }
            }
        }

        if let Some(from_arr) = t
            .get("integrate")
            .and_then(|i| i.get("from"))
            .and_then(Value::as_array)
        {
            for src_val in from_arr {
                match src_val.as_str() {
                    None | Some("") => {
                        errors.push(format!("{l}: integrate.from entries must be task ids"));
                    }
                    Some(src_id) if !deps.contains(src_id) => {
                        errors.push(format!(
                            "{l}: integrate.from '{src_id}' must be a declared dependency — add '{src_id}' to after, or its branch may not exist when the merge runs"
                        ));
                    }
                    Some(src_id) => {
                        if let Some(src) = raw_tasks
                            .iter()
                            .find(|o| o.get("id").and_then(Value::as_str) == Some(src_id))
                        {
                            if resolve_worktree_name(src, runner_can_edit).is_none() {
                                errors.push(format!(
                                    "{l}: integrate.from '{src_id}' has no write tools, so it commits nothing and owns no branch to merge — merge the tasks that WRITE, and pass '{src_id}' findings to a leaf with {{{{result:{src_id}}}}} instead"
                                ));
                            } else if src.get("when").is_some() {
                                errors.push(format!(
                                    "{l}: integrate.from '{src_id}' is when-gated — if its gate is false it is skipped before its worktree exists, so there may be no branch to merge. Merge an unconditional task, or move the gate onto this node too"
                                ));
                            }
                        }
                    }
                }
            }
        }

        if let Some(vc) = t.get("verifyCitations") {
            if !vc.is_boolean() {
                errors.push(format!(
                    "{l}: verifyCitations must be true or false (got {}) — citation-shaped returns are verified by default; false opts out",
                    to_string_js(vc)
                ));
            }
        }

        let agentless = t.get("manifest").is_some()
            || t.get("compute").is_some()
            || t.get("integrate").is_some();
        if let Some(chk) = t.get("check").filter(|_| !agentless) {
            let example = r#"["node", "check-report.mjs", "{output}"]"#;
            let valid = chk.as_array().is_some_and(|arr| {
                !arr.is_empty()
                    && arr
                        .iter()
                        .all(|a| a.as_str().is_some_and(|s| !s.is_empty()))
            });
            if !valid {
                errors.push(format!(
                    "{l}: check must be a non-empty array of strings — the command and its arguments, run without a shell; e.g. \"check\": {example}"
                ));
            } else if !chk
                .as_array()
                .unwrap()
                .iter()
                .filter_map(Value::as_str)
                .any(|s| s.contains("{output}"))
            {
                errors.push(format!(
                    "{l}: check needs {{output}} in at least one element — the file the engine writes this task's output to; e.g. \"check\": {example}"
                ));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn manifest_validates_verify_citations_boolean() {
        let tasks = vec![json!({
            "id": "a",
            "prompt": "check",
            "provider": "claude",
            "model": "sonnet",
            "verifyCitations": "yes"
        })];
        let mut errs = Vec::new();
        validate_task_relations(&tasks, &mut errs, &|_| "task 'a'".to_string(), false, None);
        assert!(
            errs.iter().any(|e| e.contains("verifyCitations") && e.contains("true or false")),
            "expected verifyCitations boolean error, got: {errs:?}"
        );
    }
}
