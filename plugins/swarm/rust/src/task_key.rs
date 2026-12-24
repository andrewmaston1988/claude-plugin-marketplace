use std::collections::HashSet;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use crate::json as js_json;
use crate::sha256;

const KEY_FIELDS: &[&str] = &[
    "prompt",
    "model",
    "provider",
    "fallbackModel",
    "fallbackProvider",
    "effort",
    "allowedTools",
    "cwd",
    "outputDir",
    "workspace",
    "worktreeName",
    "branchName",
    "contextWindow",
    "verifyCitations",
    "returns",
    "mustRead",
    "check",
    "settings",
    "compute",
    "depAliases",
    "integrate",
    "forEach",
    "childPlan",
    "manifestItem",
    "manifestIndex",
    "leafGuard",
];

fn snapshot_id_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(/\.swarm-service/snapshots/)([^/"]+)(/|")"#).unwrap())
}

fn hash_key(task: &Value, snapshot_id: &str) -> String {
    let mut def = Map::new();
    if let Some(obj) = task.as_object() {
        for &k in KEY_FIELDS {
            if let Some(v) = obj.get(k) {
                def.insert(k.to_string(), js_json::canonicalize(v));
            }
        }
    }
    let raw = js_json::to_string_js(&Value::Object(def));
    let masked = snapshot_id_re()
        .replace_all(&raw, format!("${{1}}{snapshot_id}${{3}}"))
        .into_owned();
    sha256::hex(masked.as_bytes())[..16].to_string()
}

/// Port of `taskKey(task)` (`src/task-key.mjs:47-49`).
pub fn task_key(task: &Value) -> String {
    hash_key(task, "*")
}

/// Port of `sameDefinition(prior, task)` (`src/task-key.mjs:54-58`).
pub fn same_definition(prior: &Value, task: &Value) -> bool {
    let Some(prior_key) = prior
        .get("key")
        .or_else(|| prior.get("taskKey"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    if prior_key == task_key(task) {
        return true;
    }
    let cwd = prior
        .get("originalCwd")
        .or_else(|| prior.get("cwd"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let cwd_slash = format!("{cwd}/");
    if let Some(cap) = snapshot_id_re().captures(&cwd_slash) {
        if let Some(id) = cap.get(2).map(|m| m.as_str()) {
            return prior_key == hash_key(task, id);
        }
    }
    false
}

/// Set on a stored result that no longer counts, because its input was replaced or its task was
/// edited; see `scheduler::stale`.
pub const STALE_FIELD: &str = "stale";

/// Port of `reusable(prior, task)` (`src/task-key.mjs:78-82`).
pub fn reusable(prior: Option<&Value>, task: &Value) -> bool {
    let Some(prior) = prior else {
        return false;
    };
    prior.get(STALE_FIELD).is_none() && answered(prior, task)
}

/// Whether `prior` finished ok on this same task. Its input may have been replaced since.
/// One stored without a key cannot show that a `check` ever judged it.
pub fn answered(prior: &Value, task: &Value) -> bool {
    if prior.get("ok").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    if prior.get("key").or_else(|| prior.get("taskKey")).is_none() {
        let has_check = task
            .get("check")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        return !has_check;
    }
    same_definition(prior, task)
}

/// Collect every declared upstream task ID referenced by `task` (`after`, `dependsOn`, `when.from`, `forEach.from`).
pub fn deps_of(task: &Value) -> Vec<String> {
    let mut deps = Vec::new();
    for key in ["after", "dependsOn"] {
        if let Some(arr) = task.get(key).and_then(Value::as_array) {
            for d in arr.iter().filter_map(Value::as_str) {
                if !deps.iter().any(|x| x == d) {
                    deps.push(d.to_string());
                }
            }
        }
    }
    for key in ["when", "forEach"] {
        if let Some(d) = task.get(key).and_then(|v| v.get("from")).and_then(Value::as_str)
            && !deps.iter().any(|x| x == d)
        {
            deps.push(d.to_string());
        }
    }
    deps
}

/// Port of `dependentsClosure(tasks, ids)` (`src/task-key.mjs:87-96`).
pub fn dependents_closure(tasks: &[Value], ids: &HashSet<String>) -> HashSet<String> {
    let mut out = ids.clone();
    loop {
        let mut changed = false;
        for t in tasks {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                continue;
            };
            if out.contains(id) {
                continue;
            }
            if deps_of(t).iter().any(|d| out.contains(d)) {
                out.insert(id.to_string());
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    out
}

/// Port of `cachedClosure(tasks, isCached)` (`src/task-key.mjs:98-110`).
pub fn cached_closure<F>(tasks: &[Value], is_cached: F) -> HashSet<String>
where
    F: Fn(&Value) -> bool,
{
    let mut cached: HashSet<String> = tasks
        .iter()
        .filter(|t| is_cached(t))
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    loop {
        let mut changed = false;
        for t in tasks {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                continue;
            };
            if !cached.contains(id) {
                continue;
            }
            let dep_miss = t
                .get("after")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .any(|d| !cached.contains(d))
                });
            if dep_miss {
                cached.remove(id);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    cached
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn key_is_order_independent_and_masks_wsl_snapshot_id() {
        let t1 = json!({ "prompt": "hi", "cwd": "/home/u/.swarm-service/snapshots/abc123/0-repo", "returns": { "b": 1, "a": 2 } });
        let t2 = json!({ "prompt": "hi", "cwd": "/home/u/.swarm-service/snapshots/zzz999/0-repo", "returns": { "a": 2, "b": 1 } });
        assert_eq!(task_key(&t1), task_key(&t2));
        assert_eq!(task_key(&t1).len(), 16);
    }

    #[test]
    fn reusable_respects_legacy_keyless_and_check_rule() {
        let task_no_check = json!({ "prompt": "p" });
        let task_with_check = json!({ "prompt": "p", "check": ["npm test"] });
        let prior_legacy = json!({ "ok": true });
        assert!(reusable(Some(&prior_legacy), &task_no_check));
        assert!(!reusable(Some(&prior_legacy), &task_with_check));
        assert!(answered(&prior_legacy, &task_no_check));
        assert!(!answered(&prior_legacy, &task_with_check), "its check never ran");
    }
}

#[cfg(test)]
mod wsl_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn task_key_masks_snapshot_ids_in_prompt_and_must_read() {
        let t1 = json!({
            "id": "a", "model": "sonnet", "provider": "claude",
            "prompt": "Read /home/u/.swarm-service/snapshots/run-111-222/src/lib.rs",
            "mustRead": ["/home/u/.swarm-service/snapshots/run-111-222/src/lib.rs"]
        });
        let t2 = json!({
            "id": "a", "model": "sonnet", "provider": "claude",
            "prompt": "Read /home/u/.swarm-service/snapshots/run-999-888/src/lib.rs",
            "mustRead": ["/home/u/.swarm-service/snapshots/run-999-888/src/lib.rs"]
        });
        assert_eq!(task_key(&t1), task_key(&t2));
    }

    #[test]
    fn task_key_separates_two_repos_under_one_snapshot() {
        let t1 = json!({
            "id": "a", "model": "sonnet", "provider": "claude", "prompt": "check",
            "cwd": "/home/u/.swarm-service/snapshots/run-111-222/repo-a"
        });
        let t2 = json!({
            "id": "a", "model": "sonnet", "provider": "claude", "prompt": "check",
            "cwd": "/home/u/.swarm-service/snapshots/run-111-222/repo-b"
        });
        assert_ne!(task_key(&t1), task_key(&t2));
    }
}
