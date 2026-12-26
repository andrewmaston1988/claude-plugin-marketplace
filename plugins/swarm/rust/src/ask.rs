use serde_json::{Value, json};
use std::path::Path;

use crate::clock;
use crate::config::heartbeat_ms;
use crate::governance::GovernanceIo;
use crate::io::Io;
use crate::results::lock::{check_migrate_lock, claim_engine, release_engine};
use crate::results::log::{append_run_log, write_heartbeat};
use crate::results::store::{read_manifest, read_result, read_summary};
use crate::scheduler::run_task::run_task;

pub struct AskOptions<'a> {
    pub plugin_root: &'a Path,
    pub state_dir: &'a Path,
    pub model_override: Option<&'a str>,
    pub io: &'a Io,
    pub governance_io: &'a GovernanceIo<'a>,
}

/// Port of `askLeaf` (`src/ask.mjs:23-142`): interrogates one finished leaf by resuming
/// its recorded sessionId, appends to `asks[]`, and merges the single row back into
/// `summary.json` while keeping every other row and `worktreesKept` intact.
pub async fn ask_leaf(
    results_dir: &Path,
    task_id: &str,
    question: &str,
    cfg: &Value,
    opts: &AskOptions<'_>,
) -> Result<Value, String> {
    check_migrate_lock(opts.state_dir).map_err(|e| e.to_string())?;
    let hb_ms = heartbeat_ms(cfg);
    let claim = claim_engine(results_dir, hb_ms, "ask").map_err(|e| e.to_string())?;

    let outcome = async {
        let manifest = read_manifest(results_dir)
            .ok_or_else(|| format!("no manifest.json found in {}", results_dir.display()))?;
        let mut prior_result = read_result(results_dir, task_id)
            .ok_or_else(|| format!("no prior result for task '{task_id}' in {}", results_dir.display()))?;
        let mut summary = read_summary(results_dir)
            .ok_or_else(|| format!("no summary.json found in {}", results_dir.display()))?;

        let mut task = manifest
            .get("tasks")
            .and_then(Value::as_array)
            .and_then(|arr| arr.iter().find(|t| t.get("id").and_then(Value::as_str) == Some(task_id)))
            .cloned()
            .unwrap_or_else(|| json!({ "id": task_id }));

        // Free-form ask never forces the original task's structured output schema.
        if let Some(map) = task.as_object_mut() {
            map.remove("returns");
        }
        let sid = prior_result
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                format!("task '{task_id}' has no recorded sessionId — cannot ask without a session to resume")
            })?;
        task["resume"] = json!(sid);
        if let Some(m) = opts.model_override {
            task["model"] = json!(m);
            let probe = json!({ "model": m });
            if let Ok(resolved) = crate::provider::resolve_provider_identity(&probe, cfg, true) {
                task["provider"] = json!(resolved.provider.id());
            } else if let Some(p) = crate::contracts::infer_stored_identity(Some(m)).provider {
                task["provider"] = json!(p);
            }
        } else if let Some(m) = prior_result
            .get("realModel")
            .or_else(|| prior_result.get("model"))
            .and_then(Value::as_str)
        {
            task["model"] = json!(m);
        }
        if task.get("provider").is_none()
            && let Some(p) = prior_result.get("provider").and_then(Value::as_str)
        {
            task["provider"] = json!(p);
        }
        if let Some(wt) = prior_result
            .get("worktree")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            if !Path::new(wt).exists() {
                return Err(format!(
                    "recorded worktree for task '{task_id}' is missing: {wt}"
                ));
            }
            task["cwd"] = json!(wt);
        } else if let Some(recorded_cwd) = prior_result
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            if !Path::new(recorded_cwd).exists() {
                return Err(format!(
                    "recorded invocation cwd for task '{task_id}' no longer exists: {recorded_cwd}"
                ));
            }
            task["cwd"] = json!(recorded_cwd);
        } else if task
            .get("worktreeName")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
        {
            return Err(format!(
                "task '{task_id}' ran in an isolated worktree that is no longer retained — cannot resume in manifest checkout"
            ));
        } else {
            let cwd = task
                .get("cwd")
                .or_else(|| manifest.get("cwd"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| format!("task '{task_id}' has no recorded cwd"))?;
            if !Path::new(cwd).exists() {
                return Err(format!("recorded cwd for task '{task_id}' is missing: {cwd}"));
            }
            task["cwd"] = json!(cwd);
        }

        let pid = std::process::id();
        write_heartbeat(results_dir, pid).map_err(|e| e.to_string())?;
        append_run_log(
            results_dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "run-start",
                "launcher": "rust",
                "pid": pid,
                "ask": task_id,
            }),
        )
        .map_err(|e| e.to_string())?;
        let prior_state = prior_result
            .get("state")
            .and_then(Value::as_str)
            .map(crate::task_state::TaskState::parse)
            .unwrap_or(crate::task_state::TaskState::Ok);
        log_ask_state(results_dir, task_id, &crate::task_state::TaskState::Running, None)?;

        let work = run_task(
            &task,
            question,
            cfg,
            opts.io,
            opts.plugin_root,
            results_dir,
            opts.governance_io,
            None,
        );
        tokio::pin!(work);
        let beat = std::time::Duration::from_millis(crate::config::heartbeat_ms(cfg).max(1) as u64);
        let answer = loop {
            tokio::select! {
                answer = &mut work => break answer,
                _ = tokio::time::sleep(beat) => {
                    let _ = write_heartbeat(results_dir, pid);
                }
            }
        };

        let entry = json!({
            "ts": clock::ms_to_iso(clock::now_ms()),
            "question": question,
            "ok": answer.ok,
            "answer": answer.output,
            "durationMs": answer.duration_ms,
            "tokens": answer.tokens.to_value(),
        });

        if let Some(obj) = prior_result.as_object_mut() {
            let asks = obj
                .entry("asks".to_string())
                .or_insert_with(|| Value::Array(Vec::new()));
            if let Some(arr) = asks.as_array_mut() {
                arr.push(entry.clone());
            }
            let prev_tok = obj
                .get("tokens")
                .and_then(crate::tokens::Tokens::from_value)
                .unwrap_or_default();
            obj.insert("tokens".to_string(), prev_tok.add(answer.tokens).to_value());
        }
        // Derive summary row asks, tokens, and totalTokens directly from committed rows,
        // and commit both task result and summary inside one engine-mutation fence.
        let committed_asks = prior_result.get("asks").cloned();
        let committed_tokens = prior_result.get("tokens").cloned();
        let mut total_tokens = crate::tokens::Tokens::default();
        if let Some(tasks) = summary.get_mut("tasks").and_then(Value::as_array_mut) {
            for row in tasks.iter_mut() {
                if row.get("id").and_then(Value::as_str) == Some(task_id)
                    && let Some(obj) = row.as_object_mut()
                {
                    if let Some(ref a) = committed_asks {
                        obj.insert("asks".to_string(), a.clone());
                    }
                    if let Some(ref t) = committed_tokens {
                        obj.insert("tokens".to_string(), t.clone());
                    }
                }
                if let Some(tok) = row.get("tokens").and_then(crate::tokens::Tokens::from_value) {
                    total_tokens = total_tokens.add(tok);
                }
            }
        }
        summary["totalTokens"] = total_tokens.to_value();
        let commit = commit_ask_update(results_dir, task_id, &prior_result, &summary);
        // A failed ask never downgrades the result, so the row reads as it did before.
        let _ = log_ask_state(results_dir, task_id, &prior_state, Some(&prior_result));
        commit.map_err(|e| e.to_string())?;
        let _ = append_run_log(
            results_dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "run-end",
                "ask": task_id,
                "ok": answer.ok,
            }),
        );
        Ok(entry)
    }
    .await;

    release_engine(&claim);
    outcome
}

/// One leaf's state row in `run.log`, so `status` shows an ask's leaf as running while it
/// works and puts its own state back when it ends.
fn log_ask_state(
    results_dir: &Path,
    id: &str,
    state: &crate::task_state::TaskState,
    result: Option<&Value>,
) -> Result<(), String> {
    let mut ev = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "id": id, "state": state });
    if let Some(r) = result {
        for key in ["durationMs", "tokens", "numTurns"] {
            if let Some(v) = r.get(key) {
                ev[key] = v.clone();
            }
        }
    }
    append_run_log(results_dir, &ev).map_err(|e| e.to_string())
}

/// Commit updated task result and summary inside a single engine-mutation fence, rolling back
/// the task result to its prior bytes if writing `summary.json` fails so the two files never
/// diverge and retrying an ask cannot double-append.
pub fn commit_ask_update(
    results_dir: &Path,
    task_id: &str,
    prior_result: &Value,
    summary: &Value,
) -> Result<(), crate::results::lock::LockError> {
    crate::results::lock::with_engine_mutation(results_dir, true, || {
        let res_path = crate::results::store::result_path(results_dir, task_id);
        let prev_bytes = std::fs::read(&res_path).ok();
        let elided = crate::json::elide_duplicate_output(prior_result);
        crate::fsx::write_text_atomic(&res_path, &crate::json::to_pretty_js(&elided))
            .map_err(|e| crate::results::lock::LockError::Io(e.to_string()))?;
        let sum_path = results_dir.join("summary.json");
        if let Err(e) = crate::fsx::write_text_atomic(&sum_path, &crate::json::to_pretty_js(summary)) {
            if let Some(orig) = prev_bytes {
                let _ = crate::fsx::write_bytes_atomic(&res_path, &orig);
            }
            return Err(crate::results::lock::LockError::Io(e.to_string()));
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::results::lock::{claim_engine, release_engine};

    #[test]
    fn commit_ask_update_rolls_back_task_result_when_summary_write_fails() {
        let dir = crate::temp_dir::swarm_temp_dir("ask-rollback").unwrap();
        let results_dir = dir.join("run");
        std::fs::create_dir_all(results_dir.join("results")).unwrap();
        let res_path = crate::results::store::result_path(&results_dir, "t1");
        let original = "{\n  \"id\": \"t1\",\n  \"output\": \"before\"\n}\n";
        std::fs::write(&res_path, original).unwrap();
        // Make summary.json a directory so atomic rename over it fails cleanly.
        std::fs::create_dir_all(results_dir.join("summary.json")).unwrap();

        let claim = claim_engine(&results_dir, 15_000, "ask").unwrap();
        let updated = json!({ "id": "t1", "output": "after", "asks": [{ "question": "q" }] });
        let err = commit_ask_update(&results_dir, "t1", &updated, &json!({ "ok": true }));
        release_engine(&claim);

        assert!(err.is_err(), "expected summary write error");
        let after = std::fs::read_to_string(&res_path).unwrap();
        assert_eq!(after, original, "task result must roll back when summary write fails");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
