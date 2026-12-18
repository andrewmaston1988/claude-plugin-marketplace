use serde_json::Value;
use std::collections::HashSet;

use super::relations::reaches;
use super::task_policy::{holds_edit_tools, resolve_worktree_name};
use crate::json::to_string_js;

const VERIFIER: &str = "verifier";

fn is_verifier_id(id: &str) -> bool {
    for prefix in ["verify-", "verify_", "review-", "review_", "judge-", "judge_"] {
        if id.starts_with(prefix) {
            return true;
        }
    }
    false
}

fn writer_workspaces(
    tasks: &[Value],
    exclude_verifiers: bool,
    runner_can_edit: Option<&dyn Fn(&Value) -> Option<bool>>,
) -> HashSet<String> {
    tasks
        .iter()
        .filter(|t| !(exclude_verifiers && t.get("role").and_then(Value::as_str) == Some(VERIFIER)))
        .filter_map(|t| resolve_worktree_name(t, runner_can_edit))
        .filter(|n| !n.is_empty())
        .collect()
}

/// Port of `roleErrors` (`src/manifest-role.mjs:27-60`).
pub fn role_errors(
    tasks: &[Value],
    label: &dyn Fn(&Value) -> String,
    runner_can_edit: Option<&dyn Fn(&Value) -> Option<bool>>,
) -> Vec<String> {
    let writers = writer_workspaces(tasks, true, runner_can_edit);
    let mut errors = Vec::new();
    for t in tasks {
        if t.get("role").and_then(Value::as_str) != Some(VERIFIER) {
            continue;
        }
        let l = label(t);
        if holds_edit_tools(t.get("allowedTools").and_then(Value::as_str)) {
            let tools_json = t
                .get("allowedTools")
                .map(to_string_js)
                .unwrap_or_else(|| "undefined".to_string());
            errors.push(format!(
                "{l}: role \"verifier\" may not hold edit tools — allowedTools is {tools_json}; a verifier reports and never edits.\n    Drop Edit/Write/NotebookEdit. Bash stays allowed: to read the writers' commits, keep it and the verifier runs in its own tree."
            ));
        }
        let names = t
            .get("workspace")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        if let Some(ws) = names {
            if writers.contains(ws) {
                errors.push(format!(
                    "{l}: role \"verifier\" may not name a writers' tree — \"{ws}\" is named by a task that writes; a verifier runs in its own.\n    Give it a private workspace seeded by an integrate node, and list that node in after:\n        {{ \"id\": \"seed-verify-x\", \"after\": [\"build\"], \"integrate\": {{ \"into\": \"verify-x\", \"from\": [\"build\"] }} }}\n        {{ \"id\": \"verify-x\", \"role\": \"verifier\", \"allowedTools\": \"Read,Grep,Glob,Bash\", \"workspace\": \"verify-x\", \"after\": [\"build\", \"seed-verify-x\"] }}"
                ));
            } else {
                let tid = t.get("id").and_then(Value::as_str).unwrap_or("");
                let late: Vec<String> = tasks
                    .iter()
                    .filter(|o| {
                        o.get("integrate")
                            .and_then(|i| i.get("into"))
                            .and_then(Value::as_str)
                            == Some(ws)
                            && !reaches(
                                tasks,
                                tid,
                                o.get("id").and_then(Value::as_str).unwrap_or(""),
                            )
                    })
                    .map(|o| {
                        format!(
                            "'{}'",
                            o.get("id").and_then(Value::as_str).unwrap_or("")
                        )
                    })
                    .collect();
                if !late.is_empty() {
                    let ids = late.join(", ");
                    errors.push(format!(
                        "{l}: tree \"{ws}\" is seeded by {ids}, which may run after the verifier — both are ready together.\n    Add {ids} to this task's after so the merge lands before the review starts."
                    ));
                }
            }
        }
    }
    errors
}

/// Port of `roleWarnings` (`src/manifest-role.mjs:65-84`).
pub fn role_warnings(
    tasks: &[Value],
    label: &dyn Fn(&Value) -> String,
    runner_can_edit: Option<&dyn Fn(&Value) -> Option<bool>>,
) -> Vec<String> {
    let writers = writer_workspaces(tasks, false, runner_can_edit);
    let mut warnings = Vec::new();
    for t in tasks {
        if t.get("role").is_some() {
            continue;
        }
        let id = t.get("id").and_then(Value::as_str).unwrap_or("");
        if !is_verifier_id(id) {
            continue;
        }
        let edits = holds_edit_tools(t.get("allowedTools").and_then(Value::as_str));
        let ws = t.get("workspace").and_then(Value::as_str);
        let shared = ws.is_some_and(|w| writers.contains(w));
        if !edits && !shared {
            continue;
        }
        let mut why = Vec::new();
        if edits {
            let tools_json = t
                .get("allowedTools")
                .map(to_string_js)
                .unwrap_or_else(|| "undefined".to_string());
            why.push(format!("can edit (allowedTools {tools_json})"));
        }
        if shared {
            why.push(format!("names the writers' workspace \"{}\"", ws.unwrap()));
        }
        warnings.push(format!(
            "{} looks like a verifier but {} — add \"role\": \"verifier\" and drop Edit/Write, or rename it if it really writes",
            label(t),
            why.join(" and ")
        ));
    }
    warnings
}
