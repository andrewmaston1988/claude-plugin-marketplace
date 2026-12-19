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
            let inferred = crate::contracts::infer_stored_identity(Some(m));
            if let Some(p) = inferred.provider {
                task["provider"] = json!(p);
            } else if m.starts_with("gemini-4-") {
                task["provider"] = json!("antigravity");
            } else if m.starts_with("grok-") || m.starts_with("cursor-grok-") || m.starts_with("composer-") {
                task["provider"] = json!("cursor");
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

        let answer = run_task(
            &task,
            question,
            cfg,
            opts.io,
            opts.plugin_root,
            results_dir,
            opts.governance_io,
            None,
        )
        .await;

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
        crate::results::lock::with_engine_mutation(results_dir, true, || {
            let res_path = crate::results::store::result_path(results_dir, task_id);
            let elided = crate::json::elide_duplicate_output(&prior_result);
            crate::fsx::write_text_atomic(&res_path, &crate::json::to_pretty_js(&elided))
                .map_err(|e| crate::results::lock::LockError::Io(e.to_string()))?;
            let sum_path = results_dir.join("summary.json");
            crate::fsx::write_text_atomic(&sum_path, &crate::json::to_pretty_js(&summary))
                .map_err(|e| crate::results::lock::LockError::Io(e.to_string()))?;
            Ok(())
        })
        .map_err(|e| e.to_string())?;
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
