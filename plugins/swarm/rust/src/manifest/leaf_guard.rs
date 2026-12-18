use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;

use crate::leaf_mcp::names_equal;
use crate::process;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeafGuard {
    pub name: String,
    pub command: String,
}

pub struct ProjectMatch<'a> {
    pub project: Option<&'a Value>,
    pub repo_name: String,
}

fn path_basename(p: &Path) -> String {
    p.file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string()
}

/// Port of `projectFor` (`src/manifest-leaf-guard.mjs:45-51`).
pub fn project_for<'a>(
    original_cwd: &Path,
    cfg: &'a Value,
    repo_toplevel: &dyn Fn(&Path) -> Option<String>,
) -> ProjectMatch<'a> {
    let Some(projects) = cfg.get("projects").and_then(Value::as_array) else {
        return ProjectMatch {
            project: None,
            repo_name: path_basename(original_cwd),
        };
    };
    if projects.is_empty() {
        return ProjectMatch {
            project: None,
            repo_name: path_basename(original_cwd),
        };
    }
    let top = repo_toplevel(original_cwd);
    let repo_name = top
        .as_deref()
        .map(|s| path_basename(Path::new(s)))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path_basename(original_cwd));
    let project = projects.iter().find(|p| {
        p.get("name")
            .and_then(Value::as_str)
            .is_some_and(|n| names_equal(n, &repo_name))
    });
    ProjectMatch { project, repo_name }
}

/// Port of `guardOf` (`src/manifest-leaf-guard.mjs:53-57`).
pub fn guard_of(project: Option<&Value>) -> Option<LeafGuard> {
    let p = project?;
    let cmd = p
        .get("hooks")
        .and_then(|h| h.get("preToolUse"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let name = p
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Some(LeafGuard {
        name,
        command: cmd.to_string(),
    })
}

/// Port of `probeGuard` (`src/manifest-leaf-guard.mjs:84-99`).
pub fn probe_guard(
    guard: &LeafGuard,
    original_cwd: &Path,
    label: &str,
    probed: &mut HashSet<String>,
    errors: &mut Vec<String>,
) {
    let key = format!("{}|{}", guard.name, guard.command);
    if !probed.insert(key) {
        return;
    }
    let input = json!({
        "tool_name": "Bash",
        "tool_input": { "command": "true" }
    })
    .to_string();
    let res = if cfg!(windows) {
        process::run_with_input(
            "cmd.exe",
            &["/d", "/s", "/c", &guard.command],
            Some(original_cwd),
            Some(&input),
            Some(std::time::Duration::from_secs(30)),
        )
    } else {
        process::run_with_input(
            "sh",
            &["-c", &guard.command],
            Some(original_cwd),
            Some(&input),
            Some(std::time::Duration::from_secs(30)),
        )
    };
    let status = res.status.unwrap_or(if res.error.is_some() { 1 } else { 0 });
    if status != 0 {
        let stderr = res.stderr.trim();
        errors.push(format!(
            "{label}: leaf guard for project '{}' ('{}') failed validation (exit {status}): {stderr}",
            guard.name, guard.command
        ));
    }
}
