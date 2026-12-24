//! The `integrate` step: merging source branches into one tree.

use std::collections::HashMap;
use std::path::Path;

use serde_json::{Map, Value, json};

use crate::leaf_ids::clone_id;
use crate::run_bases::base_for;
use crate::scheduler::run_task::TaskRunResult;
use crate::worktree::{branch_name_for, integrate};

/// The branches one `integrate.from` entry resolves to. A `forEach` parent owns no branch of
/// its own: its clones do, in index order. An id that recorded no branch merged nothing.
fn branches_for(source: &str, dep_results: &HashMap<String, Value>) -> Vec<String> {
    if let Some(branch) = dep_results
        .get(source)
        .and_then(|r| r.get("branch"))
        .and_then(Value::as_str)
    {
        return vec![branch.to_string()];
    }
    let mut branches = Vec::new();
    for idx in 0.. {
        let Some(clone) = dep_results.get(&clone_id(source, idx)) else {
            break;
        };
        if let Some(branch) = clone.get("branch").and_then(Value::as_str) {
            branches.push(branch.to_string());
        }
    }
    branches
}

/// Execute an `integrate` step merging source branches into `integrate.into`.
#[allow(clippy::too_many_arguments)]
pub fn run_integrate(
    task: &Value,
    dep_results: &HashMap<String, Value>,
    bases: &HashMap<String, String>,
    cfg: &Value,
    results_dir: &Path,
    dispatch_cwd: &Path,
    home: &Path,
    force: bool,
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
    // An integrate node owns the `into` tree, so its branch carries the run scope like a
    // writer's does; two runs that start the same `into` must not share a branch.
    let mut branch_task = task.clone();
    if branch_task
        .get("worktreeName")
        .and_then(Value::as_str)
        .is_none_or(str::is_empty)
    {
        branch_task["worktreeName"] = json!(into_name);
    }
    let into_branch = branch_name_for(&branch_task, cfg);
    let tree_root = crate::tree_records::tree_root_for(Some(cfg), home);
    let into_tree = crate::tree_records::tree_dir_for(results_dir, into_name, &tree_root);

    let mut sources = Vec::new();
    if let Some(from) = spec.get("from").and_then(Value::as_array) {
        for f in from.iter().filter_map(Value::as_str) {
            sources.extend(branches_for(f, dep_results));
        }
    }

    match integrate(repo, &into_tree, &into_branch, &base_sha, &sources, force) {
        Ok(out) => {
            let _ = crate::tree_records::write_tree_record(
                results_dir,
                into_name,
                &out.path,
                &out.branch,
                repo,
            );
            let merged_list = if out.merged.is_empty() {
                "nothing".to_string()
            } else {
                out.merged.join(", ")
            };
            let mut text = format!("merged {merged_list} into {}", out.branch);
            if let Some(conflict) = &out.conflict {
                text.push_str(&format!(
                    "; conflict on {}: {}, left in the tree",
                    conflict.branch,
                    conflict.paths.join(", ")
                ));
                if !out.pending.is_empty() {
                    text.push_str(&format!(
                        "; still to merge after resolving, in order: {}",
                        out.pending.join(", ")
                    ));
                }
            } else {
                text.push_str(" cleanly");
            }
            let mut m = Map::new();
            m.insert("into".to_string(), json!(into_name));
            m.insert("branch".to_string(), json!(out.branch));
            m.insert("merged".to_string(), json!(out.merged));
            m.insert("conflicts".to_string(), json!(out.conflicts));
            m.insert(
                "conflict".to_string(),
                match &out.conflict {
                    Some(c) => json!({ "branch": c.branch, "paths": c.paths }),
                    None => Value::Null,
                },
            );
            m.insert("pending".to_string(), json!(out.pending));
            let val = Value::Object(m);
            TaskRunResult {
                ok: true,
                exit_code: Some(0),
                output: text,
                output_json: Some(val),
                model: Some("integrate".to_string()),
                branch: Some(out.branch),
                worktree: Some(out.path.to_string_lossy().into_owned()),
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
