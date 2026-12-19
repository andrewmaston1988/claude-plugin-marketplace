use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use crate::clock;
use crate::coverage::coverage_retry_block;
use crate::governance::GovernanceIo;
use crate::invocation::CursorTreeGuard;
use crate::io::Io;
use crate::leaf_notices::with_leaf_notices;
use crate::results::log::append_run_log;
use crate::results::store::{transcript_path, write_result};
use crate::run_bases::base_for;
use crate::runner::runner_of;
use crate::scheduler::check_run::{CHECK_DEADLINE_MS, CheckOutcome, run_check};
use crate::scheduler::commit_gate::{
    UNCOMMITTED_WORK, can_edit_files, commit_ask_prompt, uncommitted_failure_message,
};
use crate::scheduler::contract::{
    CONTRACT_CHECK_REASKS, CONTRACT_COVERAGE_REASKS, CONTRACT_SCHEMA_REASKS,
    build_schema_correction, evaluate_citations, evaluate_coverage, evaluate_schema,
};
use crate::scheduler::run_task::{TaskRunResult, run_task, substitute_templates};
use crate::worktree::{branch_name_for, collect, is_dirty, prepare_isolation};

fn merge_reask(cur: &TaskRunResult, next: &TaskRunResult) -> TaskRunResult {
    let mut combined = cur.clone();
    combined.duration_ms = cur.duration_ms.saturating_add(next.duration_ms);
    combined.tokens = cur.tokens.add(next.tokens);
    if cur.cost_usd.is_some() || next.cost_usd.is_some() {
        combined.cost_usd = Some(cur.cost_usd.unwrap_or(0.0) + next.cost_usd.unwrap_or(0.0));
    }
    if cur.num_turns.is_some() || next.num_turns.is_some() {
        combined.num_turns = Some(cur.num_turns.unwrap_or(0) + next.num_turns.unwrap_or(0));
    }
    if next.session_id.is_some() {
        combined.session_id = next.session_id.clone();
    }
    combined
}

/// Launch one agent leaf from seat to settle: isolation, notices, retry/fallback ladder,
/// ordered leaf contract (schema -> citations -> coverage -> check -> commit gate),
/// worktree collection, and result persistence (`src/scheduler/launch.mjs`).
#[allow(clippy::too_many_arguments)]
pub async fn launch_leaf(
    task: &Value,
    dep_results: &HashMap<String, Value>,
    bases: &HashMap<String, String>,
    cfg: &Value,
    io: &Io,
    plugin_root: &Path,
    results_dir: &Path,
    governance_io: &GovernanceIo<'_>,
    cancelled: Option<Arc<AtomicBool>>,
) -> TaskRunResult {
    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("leaf");
    let runner = runner_of(task, cfg);
    let mut effective_task = task.clone();

    // 1. Prepare worktree isolation if the task owns a worktree
    let mut prepared_tree: Option<(PathBuf, String, String, PathBuf)> = None;
    if let Some(wt_name) = task
        .get("worktreeName")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let repo = PathBuf::from(
            task.get("originalCwd")
                .or_else(|| task.get("cwd"))
                .and_then(Value::as_str)
                .unwrap_or("."),
        );
        let branch = branch_name_for(task, cfg);
        let tree_path = results_dir.join("trees").join(wt_name);
        match base_for(bases, &repo, Some(results_dir)) {
            Ok(Some(base_sha)) => match prepare_isolation(&repo, &tree_path, &branch, &base_sha, false) {
                Ok(prep) => {
                    effective_task["cwd"] = json!(prep.path.to_string_lossy().into_owned());
                    prepared_tree = Some((prep.path, prep.branch, prep.base_sha, repo));
                }
                Err(e) => {
                    let res = TaskRunResult {
                        ok: false,
                        output: format!("worktree setup failed: {e}"),
                        error_code: Some("worktree".to_string()),
                        ..TaskRunResult::default()
                    };
                    let _ = write_result(results_dir, task_id, &res.to_json(task_id, "failed"));
                    return res;
                }
            },
            Ok(None) => {}
            Err(e) => {
                let res = TaskRunResult {
                    ok: false,
                    output: e,
                    error_code: Some("worktree".to_string()),
                    ..TaskRunResult::default()
                };
                let _ = write_result(results_dir, task_id, &res.to_json(task_id, "failed"));
                return res;
            }
        }
    }

    // Install Cursor tree guard if running on cursor in a tree
    let _cursor_guard = if runner == "cursor" {
        let tree = effective_task
            .get("cwd")
            .and_then(Value::as_str)
            .map(Path::new)
            .unwrap_or_else(|| Path::new("."));
        CursorTreeGuard::install(tree, &plugin_root.join("bin").join("swarm-hook.cmd")).ok()
    } else {
        None
    };

    let raw_prompt = effective_task
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("");
    let expanded = substitute_templates(raw_prompt, dep_results);
    let prompt = with_leaf_notices(&expanded, &effective_task, cfg, &runner, &[], 0);

    // 2. Run + retry/fallback ladder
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
        &effective_task,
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
        if cur.error_code.as_deref() == Some("spawn") && spawn_tries < max_spawn_retries {
            spawn_tries += 1;
            cur = run_task(
                &effective_task,
                &prompt,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            continue;
        }
        if cur.rate_limited && rl_tries < max_rl_retries {
            rl_tries += 1;
            tokio::time::sleep(Duration::from_millis(rl_backoff_ms.min(5_000))).await;
            cur = run_task(
                &effective_task,
                &prompt,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            continue;
        }
        if cur.quota_hit
            && let Some(fb) = effective_task
                .get("fallbackModel")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        {
            effective_task["model"] = json!(fb);
            effective_task.as_object_mut().map(|m| m.remove("fallbackModel"));
            let _ = append_run_log(
                results_dir,
                &json!({
                    "ts": clock::ms_to_iso(clock::now_ms()),
                    "event": "fallback",
                    "id": task_id,
                    "model": fb,
                }),
            );
            cur = run_task(
                &effective_task,
                &prompt,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            continue;
        }
        break;
    }

    let task_cwd = PathBuf::from(
        effective_task
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("."),
    );

    // 3. Ordered leaf contract: schema -> citations -> coverage -> check -> commit gate
    if cur.ok
        && let Some(schema) = effective_task.get("returns").filter(|v| !v.is_null()).cloned()
    {
        let mut eval = evaluate_schema(&cur.output, &schema);
        let mut attempts = 0usize;
        while !eval.valid && attempts < CONTRACT_SCHEMA_REASKS && cur.session_id.is_some() {
            attempts += 1;
            let corr = build_schema_correction(&eval.errors);
            let mut reask_task = effective_task.clone();
            reask_task["resume"] = json!(cur.session_id.as_deref().unwrap_or(""));
            let next = run_task(
                &reask_task,
                &corr,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            cur = merge_reask(&cur, &next);
            if next.ok {
                cur.output = next.output;
                eval = evaluate_schema(&cur.output, &schema);
            } else {
                break;
            }
        }
        if eval.valid {
            cur.output_json = eval.parsed;
        } else {
            cur.ok = false;
            cur.raw_output = Some(cur.output.clone());
            cur.error_code = Some("schema".to_string());
            cur.output = format!("schema validation failed: {}", eval.errors.join("; "));
        }
    }

    if cur.ok
        && let Some(ref oj) = cur.output_json
    {
        let cites = evaluate_citations(oj, &task_cwd);
        if !cites.refuted.is_empty() {
            let _ = append_run_log(
                results_dir,
                &json!({
                    "ts": clock::ms_to_iso(clock::now_ms()),
                    "event": "citations",
                    "id": task_id,
                    "verified": cites.verified,
                    "refuted": cites.refuted,
                }),
            );
        }
    }

    if cur.ok
        && let Some(must_read) = effective_task.get("mustRead").and_then(Value::as_array)
        && !must_read.is_empty()
    {
        let mut attempts = 0usize;
        loop {
            let tx = std::fs::read_to_string(transcript_path(results_dir, task_id)).unwrap_or_default();
            let cov = evaluate_coverage(must_read, &tx, &task_cwd);
            if cov.missed_items == 0 || attempts >= CONTRACT_COVERAGE_REASKS || cur.session_id.is_none() {
                let _ = append_run_log(
                    results_dir,
                    &json!({
                        "ts": clock::ms_to_iso(clock::now_ms()),
                        "event": "coverage",
                        "id": task_id,
                        "coverage": cov.to_stamp(),
                    }),
                );
                break;
            }
            attempts += 1;
            let retry_msg = coverage_retry_block(&cov);
            let mut reask_task = effective_task.clone();
            reask_task["resume"] = json!(cur.session_id.as_deref().unwrap_or(""));
            let next = run_task(
                &reask_task,
                &retry_msg,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            cur = merge_reask(&cur, &next);
            if next.ok {
                cur.output = next.output;
            } else {
                break;
            }
        }
    }

    if cur.ok
        && let Some(check_arr) = effective_task.get("check").and_then(Value::as_array)
    {
        let check_argv: Vec<String> = check_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        if !check_argv.is_empty() {
            let cap = cfg.get("resultInlineCap").and_then(Value::as_u64).unwrap_or(4000) as usize;
            let mut attempts = 0usize;
            loop {
                let chk = run_check(
                    task_id,
                    &check_argv,
                    &cur.output,
                    &task_cwd,
                    results_dir,
                    cap,
                    CHECK_DEADLINE_MS,
                    cancelled.clone(),
                )
                .await;
                match chk.outcome {
                    CheckOutcome::Pass => break,
                    CheckOutcome::Reject if attempts < CONTRACT_CHECK_REASKS && cur.session_id.is_some() => {
                        attempts += 1;
                        let mut reask_task = effective_task.clone();
                        reask_task["resume"] = json!(cur.session_id.as_deref().unwrap_or(""));
                        let next = run_task(
                            &reask_task,
                            &chk.text,
                            cfg,
                            io,
                            plugin_root,
                            results_dir,
                            governance_io,
                            cancelled.clone(),
                        )
                        .await;
                        cur = merge_reask(&cur, &next);
                        if next.ok {
                            cur.output = next.output;
                        } else {
                            break;
                        }
                    }
                    CheckOutcome::Reject | CheckOutcome::Broken | CheckOutcome::Cancelled => {
                        cur.ok = false;
                        cur.error_code = Some("check".to_string());
                        cur.output = chk.text;
                        break;
                    }
                }
            }
        }
    }

    // 4. Commit gate & worktree collection
    if let Some((tree_path, branch, base_sha, repo)) = prepared_tree {
        if cur.ok && can_edit_files(&effective_task, &runner, cfg) && is_dirty(&tree_path) {
            let had_session = cur.session_id.is_some();
            if let Some(ref sid) = cur.session_id.clone() {
                let mut reask_task = effective_task.clone();
                reask_task["resume"] = json!(sid);
                let ask = commit_ask_prompt(Some(1), &[task_id.to_string()]);
                let next = run_task(
                    &reask_task,
                    &ask,
                    cfg,
                    io,
                    plugin_root,
                    results_dir,
                    governance_io,
                    cancelled.clone(),
                )
                .await;
                cur = merge_reask(&cur, &next);
            }
            if is_dirty(&tree_path) {
                cur.ok = false;
                cur.raw_output = Some(cur.output.clone());
                cur.error_code = Some(UNCOMMITTED_WORK.to_string());
                cur.output = uncommitted_failure_message(
                    &branch,
                    Some(1),
                    0,
                    false,
                    false,
                    had_session,
                    &[task_id.to_string()],
                );
            }
        }
        if let Ok(collected) = collect(&repo, &tree_path, &branch, &base_sha, !cur.ok) {
            cur.commits = collected.commits;
            if collected.kept {
                cur.branch = Some(collected.branch);
                cur.worktree = Some(collected.path.to_string_lossy().into_owned());
            }
        }
    }

    let state = if cur.ok { "ok" } else { "failed" };
    let mut row = cur.to_json(task_id, state);
    row["taskKey"] = json!(crate::task_key::task_key(task));
    let _ = write_result(results_dir, task_id, &row);
    cur
}
