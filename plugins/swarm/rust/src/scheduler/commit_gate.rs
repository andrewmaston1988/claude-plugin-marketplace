use serde_json::Value;

use crate::invocation::codex_sandbox;
use crate::manifest::task_policy::holds_edit_tools;
use crate::provider::ProviderKind;

pub const UNCOMMITTED_WORK: &str = "UNCOMMITTED_WORK";

/// Port of `canEditFiles` (`src/scheduler/commit-gate.mjs:14-23`).
pub fn can_edit_files(task: &Value, runner: &str, cfg: &Value) -> bool {
    if let Some(provider) = task
        .get("provider")
        .and_then(Value::as_str)
        .and_then(ProviderKind::parse)
        && let Some(own) = provider.can_edit_files()
    {
        return own;
    }
    if runner != "codex" {
        return holds_edit_tools(task.get("allowedTools").and_then(Value::as_str));
    }
    codex_sandbox(task, cfg).is_ok_and(|sb| sb == "workspace-write")
}

pub fn commit_ask_prompt(uncommitted_files: Option<usize>, task_ids: &[String]) -> String {
    let shared = if task_ids.len() > 1 {
        format!(" (a tree shared by {})", task_ids.join(", "))
    } else {
        String::new()
    };
    let state = match uncommitted_files {
        None => format!("Your tree{shared} could not be measured — git status failed there."),
        Some(n) => format!(
            "{n} file{} uncommitted in your tree{shared}.",
            if n == 1 { " is" } else { "s are" }
        ),
    };
    format!("{state} Commit your work, then end your turn.")
}

pub fn uncommitted_failure_message(
    branch: &str,
    files: Option<usize>,
    commits_ahead: usize,
    reverted: bool,
    unverified: bool,
    had_session: bool,
    task_ids: &[String],
) -> String {
    let plural = |n: usize, w: &str| format!("{n} {w}{}", if n == 1 { "" } else { "s" });
    let group = if task_ids.len() > 1 {
        format!(" [tasks: {}]", task_ids.join(", "))
    } else {
        String::new()
    };
    let what = if reverted {
        format!("every edit in {branch} was reverted, leaving no commit")
    } else if unverified {
        format!(
            "the tree in {branch} ended clean with no commit ({} ahead) after a status that could not be measured",
            plural(commits_ahead, "commit")
        )
    } else if let Some(n) = files {
        format!(
            "{} left uncommitted in {branch} ({} ahead)",
            plural(n, "file"),
            plural(commits_ahead, "commit")
        )
    } else {
        format!("the tree in {branch} could not be measured (git status failed)")
    };
    let after = if had_session {
        " after one commit re-ask"
    } else {
        ""
    };
    let next = if reverted || unverified {
        "Re-running resumes the leaf to redo and commit its edits."
    } else {
        "The tree is kept; re-running resumes the leaf there to commit."
    };
    format!("{UNCOMMITTED_WORK}: {what}{after}{group}. {next}")
}
