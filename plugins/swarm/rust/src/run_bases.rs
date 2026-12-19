use serde_json::{Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::fsx;
use crate::git::checkout_toplevel;
use crate::manifest::task_policy::resolve_worktree_name;
use crate::results::lock::with_engine_mutation;
use crate::worktree::repo_head;

pub const BASES_FILE: &str = "bases.json";

fn is_sha40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn read_persisted(file: &Path) -> Result<Option<HashMap<String, String>>, String> {
    if !file.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(file).map_err(|e| format!("read {BASES_FILE}: {e}"))?;
    let raw: Value = serde_json::from_str(&text)
        .map_err(|_| format!("{BASES_FILE} is not valid JSON — delete it to recapture this run's base commits"))?;
    let Some(obj) = raw.as_object() else {
        return Err(format!("{BASES_FILE} must map a repo path to its dispatch commit"));
    };
    let mut out = HashMap::new();
    for (repo, v) in obj {
        let Some(sha) = v.as_str().filter(|s| is_sha40(s)) else {
            return Err(format!(
                "{BASES_FILE} holds a malformed commit for {repo} ({v}) — delete it to recapture it"
            ));
        };
        out.insert(repo.clone(), sha.to_string());
    }
    Ok(Some(out))
}

fn holds_tree(task: &Value) -> bool {
    resolve_worktree_name(task, None).is_some()
        || task
            .get("integrate")
            .and_then(|i| i.get("into"))
            .is_some_and(|v| !v.is_null())
}

/// Port of `captureBases` (`src/run-bases.mjs:60-91`).
pub fn capture_bases(
    tasks: &[Value],
    results_dir: &Path,
    dispatch_cwd: &Path,
    force: bool,
) -> Result<HashMap<String, String>, String> {
    let file = results_dir.join(BASES_FILE);
    let mut bases = if force {
        HashMap::new()
    } else {
        read_persisted(&file)?.unwrap_or_default()
    };
    let mut tops: HashMap<String, Option<String>> = HashMap::new();
    let all_tasks: Vec<&Value> = tasks
        .iter()
        .flat_map(|t| {
            if let Some(child_tasks) = t
                .get("childPlan")
                .and_then(|cp| cp.get("tasks"))
                .and_then(Value::as_array)
            {
                child_tasks.iter().collect::<Vec<_>>()
            } else {
                vec![t]
            }
        })
        .collect();

    for t in all_tasks {
        if !holds_tree(t) {
            continue;
        }
        let repo = t
            .get("originalCwd")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                if t.get("integrate").is_some_and(|v| !v.is_null()) {
                    Some(dispatch_cwd.to_string_lossy().into_owned())
                } else {
                    t.get("cwd").and_then(Value::as_str).map(str::to_string)
                }
            });
        let Some(repo) = repo.filter(|s| !s.is_empty()) else {
            continue;
        };
        let top = tops
            .entry(repo.clone())
            .or_insert_with(|| checkout_toplevel(Path::new(&repo)))
            .clone();
        let Some(top) = top else {
            continue;
        };
        if bases.contains_key(&top) {
            continue;
        }
        let sha = repo_head(Path::new(&repo)).ok_or_else(|| {
            format!("cannot resolve HEAD in {repo} — a task with a tree needs a repo to cut it from")
        })?;
        bases.insert(top, sha);
    }

    let mut obj = Map::new();
    let mut keys: Vec<&String> = bases.keys().collect();
    keys.sort();
    for k in keys {
        obj.insert(k.clone(), Value::String(bases[k].clone()));
    }
    let body = crate::json::to_pretty_js(&Value::Object(obj));
    with_engine_mutation(results_dir, true, || {
        fsx::write_text_atomic(&file, &body).map_err(|e| crate::results::lock::LockError::Io(e.to_string()))
    })
    .map_err(|e| e.to_string())?;
    Ok(bases)
}

/// Port of `baseFor` (`src/run-bases.mjs:98-106`).
pub fn base_for(
    bases: &HashMap<String, String>,
    repo: &Path,
    results_dir: Option<&Path>,
) -> Result<Option<String>, String> {
    let Some(top) = checkout_toplevel(repo) else {
        return Ok(None);
    };
    if let Some(sha) = bases.get(&top) {
        return Ok(Some(sha.clone()));
    }
    let remedy = results_dir
        .map(|d| {
            format!(
                " — stop the run and delete {} so the next one recaptures every repo it needs",
                d.join(BASES_FILE).display()
            )
        })
        .unwrap_or_default();
    Err(format!(
        "{top} has no pinned base commit for this run: it was not captured at dispatch{remedy}"
    ))
}
