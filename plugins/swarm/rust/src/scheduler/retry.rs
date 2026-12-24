//! The run-and-retry ladder for one leaf: spawn failures, rate limits, and the fallback model.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::{Value, json};

use crate::clock;
use crate::contracts::identity_of;
use crate::governance::GovernanceIo;
use crate::io::Io;
use crate::leaf_notices::with_leaf_notices;
use crate::results::log::append_run_log;
use crate::runner::runner_of;
use crate::scheduler::closing::log_task_state;
use crate::scheduler::contract::merge_reask;
use crate::scheduler::run_task::{TaskRunResult, run_task};
use crate::scheduler::session::carry_session;

/// Show the wait in `status`: without these rows a leaf backing off reads as a quiet one.
fn log_retry(results_dir: &Path, id: &str, attempt: usize, max: usize, delay_ms: u64) {
    log_task_state(results_dir, id, "retrying", None);
    let note = format!("retry {attempt}/{max} in {}s", delay_ms / 1000);
    let row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "id": id, "event": "activity", "activity": note });
    let _ = append_run_log(results_dir, &row);
}

/// Keep every attempt's spend and time, but read the verdict from the attempt that settled.
fn after_attempt(prev: &TaskRunResult, next: TaskRunResult) -> TaskRunResult {
    let mut combined = merge_reask(prev, &next);
    combined.ok = next.ok;
    combined.exit_code = next.exit_code;
    combined.output = next.output;
    combined.raw_output = next.raw_output;
    combined.output_json = next.output_json;
    combined.error_code = next.error_code;
    combined.stop_reason = next.stop_reason;
    combined.quota_hit = next.quota_hit;
    combined.rate_limited = next.rate_limited;
    combined.branch = next.branch;
    combined.worktree = next.worktree;
    combined.commits = next.commits;
    combined.claim_lost = next.claim_lost;
    combined.citations = next.citations;
    combined.coverage = next.coverage;
    combined.real_model = next.real_model;
    combined.api_key_source = next.api_key_source;
    combined.provider = next.provider;
    combined.model = next.model;
    combined.runner = next.runner;
    combined.prompt = next.prompt;
    combined
}

/// Run the leaf, retrying a spawn error and a rate limit and falling back to its
/// `fallbackModel` after a quota hit. `effective_task` keeps any model the fallback set.
#[allow(clippy::too_many_arguments)]
pub async fn run_with_retries(
    effective_task: &mut Value,
    expanded: &str,
    task_id: &str,
    cfg: &Value,
    io: &Io,
    plugin_root: &Path,
    results_dir: &Path,
    governance_io: &GovernanceIo<'_>,
    cancelled: &Option<Arc<AtomicBool>>,
    keep_prior: bool,
) -> TaskRunResult {
    let mut runner = runner_of(effective_task, cfg);
    let mut prompt = with_leaf_notices(expanded, effective_task, cfg, &runner, &[], 0);

    let max_spawn_retries = cfg
        .get("retry")
        .and_then(|r| r.get("spawnError"))
        .and_then(Value::as_u64)
        .unwrap_or(1) as usize;
    let max_rl_retries = cfg
        .get("retry")
        .and_then(|r| r.get("rateLimited"))
        .and_then(Value::as_u64)
        .unwrap_or(2) as usize;
    let rl_backoff_ms = cfg
        .get("retry")
        .and_then(|r| r.get("backoffMs"))
        .and_then(Value::as_u64)
        .unwrap_or(30_000);

    let mut cur = run_task(
        effective_task,
        &prompt,
        cfg,
        io,
        plugin_root,
        results_dir,
        governance_io,
        cancelled.clone(),
    )
    .await;

    let mut spawn_tries = 0usize;
    let mut rl_tries = 0usize;
    while !cur.ok {
        // A finished leaf that meets usage keeps its result: no retry and no fallback.
        if keep_prior && (cur.quota_hit || cur.rate_limited) {
            break;
        }
        if cancelled
            .as_ref()
            .is_some_and(|c| c.load(Ordering::Relaxed))
        {
            break;
        }
        if cur.error_code.as_deref() == Some("spawn") && spawn_tries < max_spawn_retries {
            spawn_tries += 1;
            let next = run_task(
                effective_task,
                &prompt,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            cur = after_attempt(&cur, next);
            continue;
        }
        if cur.rate_limited && rl_tries < max_rl_retries {
            rl_tries += 1;
            let delay_ms = rl_backoff_ms.saturating_mul(3u64.saturating_pow(rl_tries as u32 - 1));
            carry_session(effective_task, &cur);
            log_retry(results_dir, task_id, rl_tries, max_rl_retries, delay_ms);
            let sleep = tokio::time::sleep(Duration::from_millis(delay_ms));
            tokio::pin!(sleep);
            loop {
                tokio::select! {
                    _ = &mut sleep => break,
                    _ = tokio::time::sleep(Duration::from_millis(100)) => {
                        if cancelled.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
                            break;
                        }
                    }
                }
            }
            if cancelled
                .as_ref()
                .is_some_and(|c| c.load(Ordering::Relaxed))
            {
                break;
            }
            log_task_state(results_dir, task_id, "running", None);
            let next = run_task(
                effective_task,
                &prompt,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            cur = after_attempt(&cur, next);
            continue;
        }
        // A quota hit switches at once; a rate limit switches once its retries are spent.
        if (cur.quota_hit || cur.rate_limited)
            && let Some(fb) = effective_task
                .get("fallbackModel")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        {
            let from = identity_of(effective_task);
            effective_task["model"] = json!(fb);
            if let Some(fb_prov) = effective_task
                .get("fallbackProvider")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
            {
                effective_task["provider"] = json!(fb_prov);
            }
            if let Some(map) = effective_task.as_object_mut() {
                map.remove("fallbackModel");
                map.remove("fallbackProvider");
            }
            carry_session(effective_task, &cur);
            // The fallback model gets its own retry budget.
            rl_tries = 0;
            spawn_tries = 0;
            runner = runner_of(effective_task, cfg);
            prompt = with_leaf_notices(expanded, effective_task, cfg, &runner, &[], 0);
            let _ = append_run_log(
                results_dir,
                &json!({
                    "ts": clock::ms_to_iso(clock::now_ms()),
                    "event": "fallback",
                    "id": task_id,
                    "fromModel": from.model,
                    "fromProvider": from.provider,
                    "toModel": fb,
                    "toProvider": identity_of(effective_task).provider,
                }),
            );
            let next = run_task(
                effective_task,
                &prompt,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            cur = after_attempt(&cur, next);
            continue;
        }
        break;
    }
    cur
}
