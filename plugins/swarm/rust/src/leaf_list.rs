use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::leaf_ids::{DIGEST_ID, child_id, is_sentinel_model as is_core_sentinel, parse_clone_id};
use crate::results::store::read_result;

fn is_sentinel_model(model: &str) -> bool {
    model == "skipped" || is_core_sentinel(model)
}

#[derive(Debug, Clone)]
pub struct ListedLeaf {
    pub id: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub runner: Option<String>,
    pub result: Value,
    pub result_path: PathBuf,
    pub transcript_path: PathBuf,
}

fn clones_for<'a>(base: &str, result_ids: &'a [String]) -> Vec<&'a str> {
    result_ids
        .iter()
        .filter_map(|id| {
            let (parent, _idx) = parse_clone_id(id)?;
            (parent == base).then_some(id.as_str())
        })
        .collect()
}

fn manifest_result_ids(manifest: &Value, result_ids: &[String]) -> Option<HashSet<String>> {
    let tasks = manifest.get("tasks")?.as_array()?;
    let mut allowed = HashSet::new();
    if manifest.get("digest").is_some_and(|v| !v.is_null() && v != &Value::Bool(false)) {
        allowed.insert(DIGEST_ID.to_string());
    }
    for task in tasks {
        let Some(id) = task.get("id").and_then(Value::as_str) else {
            continue;
        };
        allowed.insert(id.to_string());
        let expanded: Vec<String> = if task.get("forEach").is_some_and(|v| !v.is_null()) {
            clones_for(id, result_ids)
                .into_iter()
                .map(str::to_string)
                .collect()
        } else {
            vec![id.to_string()]
        };
        for eid in &expanded {
            allowed.insert(eid.clone());
        }
        if let Some(children) = task.get("child").and_then(Value::as_array) {
            for parent_id in &expanded {
                for child in children {
                    let Some(cid_base) = child.get("id").and_then(Value::as_str) else {
                        continue;
                    };
                    let cid = child_id(parent_id, cid_base);
                    allowed.insert(cid.clone());
                    if child.get("forEach").is_some_and(|v| !v.is_null()) {
                        for clone in clones_for(&cid, result_ids) {
                            allowed.insert(clone.to_string());
                        }
                    }
                }
            }
        }
    }
    Some(allowed)
}

/// Port of `listLeavesFrom` (`src/leaf-list.mjs:40-64`).
pub fn list_leaves_from(dir: &Path, gradeable: bool) -> Vec<ListedLeaf> {
    let results_root = dir.join("results");
    let Ok(entries) = fs::read_dir(&results_root) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.strip_suffix(".json").map(str::to_string)
        })
        .collect();
    ids.sort();

    let allowed = fs::read_to_string(dir.join("manifest.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|m| manifest_result_ids(&m, &ids));

    let mut out = Vec::new();
    for id in ids {
        if let Some(ref set) = allowed
            && !set.contains(&id)
        {
            continue;
        }
        let Some(result) = read_result(dir, &id) else {
            continue;
        };
        let model = result
            .get("model")
            .and_then(Value::as_str)
            .map(str::to_string);
        let stale = result.get(crate::task_key::STALE_FIELD).is_some();
        if gradeable && (stale || model.as_deref().is_none_or(is_sentinel_model)) {
            continue;
        }
        out.push(ListedLeaf {
            result_path: results_root.join(format!("{id}.json")),
            transcript_path: results_root.join(format!("{id}.log")),
            provider: result
                .get("provider")
                .and_then(Value::as_str)
                .map(str::to_string),
            runner: result
                .get("runner")
                .and_then(Value::as_str)
                .map(str::to_string),
            model,
            id,
            result,
        });
    }
    out
}
