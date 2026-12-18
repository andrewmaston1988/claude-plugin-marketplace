use serde_json::Value;

use crate::citations::citation_paths;
use crate::contracts::CONTRACT_CHECK_REASKS;

fn flatten_with_children(tasks: &[Value], prefix: &str, out: &mut Vec<(String, Value)>) {
    for t in tasks {
        let raw_id = t.get("id").and_then(Value::as_str).unwrap_or("");
        let id = if prefix.is_empty() {
            raw_id.to_string()
        } else {
            format!("{prefix}~{raw_id}")
        };
        out.push((id.clone(), t.clone()));
        if let Some(child_tasks) = t
            .get("childPlan")
            .and_then(|cp| cp.get("tasks"))
            .and_then(Value::as_array)
        {
            flatten_with_children(child_tasks, &id, out);
        }
    }
}

/// Port of `contractSummaryLines` (`src/validate-summary.mjs:16-49`).
pub fn contract_summary_lines(tasks: &[Value]) -> Vec<String> {
    let mut lines = Vec::new();
    let mut flat = Vec::new();
    flatten_with_children(tasks, "", &mut flat);

    let ret: Vec<&(String, Value)> = flat
        .iter()
        .filter(|(_, t)| t.get("returns").is_some_and(|v| !v.is_null()))
        .collect();
    if !ret.is_empty() {
        let ids: Vec<&str> = ret.iter().map(|(id, _)| id.as_str()).collect();
        lines.push(format!(
            "returns validated: {} (invalid output gets up to 3 corrective re-asks, then fails)",
            ids.join(", ")
        ));
    }

    let cited: Vec<&str> = ret
        .iter()
        .filter(|(_, t)| {
            t.get("verifyCitations").and_then(Value::as_bool) != Some(false)
                && t.get("returns")
                    .is_some_and(|r| !citation_paths(r, "").is_empty())
        })
        .map(|(id, _)| id.as_str())
        .collect();
    if !cited.is_empty() {
        lines.push(format!(
            "citations verified mechanically: {} (file/line/quote checked against the task cwd; a refuted citation gets one corrective re-ask, then is annotated — never fails the leaf)",
            cited.join(", ")
        ));
    }

    let must_read: Vec<&(String, Value)> = flat
        .iter()
        .filter(|(_, t)| t.get("mustRead").and_then(Value::as_array).is_some())
        .collect();
    if !must_read.is_empty() {
        let desc: Vec<String> = must_read
            .iter()
            .map(|(id, t)| {
                let arr = t["mustRead"].as_array().unwrap();
                let n = arr.len();
                let has_index = arr
                    .iter()
                    .any(|e| e.as_object().is_some_and(|o| o.contains_key("index")));
                let noun = if n == 1 { "entry" } else { "entries" };
                let idx = if has_index { ", index" } else { "" };
                format!("{id} ({n} {noun}{idx})")
            })
            .collect();
        lines.push(format!(
            "must-read enforced: {} (transcript checked against mustRead; re-asks continue while the leaf closes lines, a shortfall is recorded, but a leaf that read none of its inputs fails)",
            desc.join(", ")
        ));
    }

    let checked: Vec<&str> = flat
        .iter()
        .filter(|(_, t)| {
            t.get("check")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
        })
        .map(|(id, _)| id.as_str())
        .collect();
    if !checked.is_empty() {
        lines.push(format!(
            "output check: {} (the named command runs on the output; a rejection gets up to {CONTRACT_CHECK_REASKS} corrective re-asks with the checker's own output, then fails the leaf — a broken or timed-out checker fails it at once)",
            checked.join(", ")
        ));
    }

    lines
}
