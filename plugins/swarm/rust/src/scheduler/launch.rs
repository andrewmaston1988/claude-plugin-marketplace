use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::clock;
use crate::governance::GovernanceIo;
use crate::invocation::{CursorTreeGuard, hook_wrapper_path};
use crate::io::Io;
use crate::leaf_notices::with_leaf_notices;
use crate::results::lock::LockError;
use crate::results::log::append_run_log;
use crate::results::store::write_result;
use crate::run_bases::base_for;
use crate::runner::runner_of;
use crate::scheduler::commit_gate::{
    UNCOMMITTED_WORK, can_edit_files, commit_ask_prompt, uncommitted_failure_message,
};
use crate::scheduler::contract::{reask_leaf, run_leaf_contracts};
use crate::contracts::identity_of;
use crate::manifest::task_policy::has_write_tools;
use crate::scheduler::closing::log_task_state;
use crate::scheduler::session::{carry_session, choose_resume};
use crate::worktree::cwd::tree_cwd;
use crate::scheduler::run_task::{TaskRunResult, run_task, substitute_templates};
use crate::worktree::{branch_name_for, collect, prepare_isolation};

fn write_result_or_cancel(
    results_dir: &Path,
    task_id: &str,
    row: &Value,
    cancelled: &Option<Arc<AtomicBool>>,
) -> Result<(), (bool, String)> {
    match write_result(results_dir, task_id, row) {
        Ok(_) => Ok(()),
        Err(LockError::ClaimLost(msg)) => {
            if let Some(c) = cancelled {
                c.store(true, Ordering::Relaxed);
            }
            Err((true, msg))
        }
        Err(e) => Err((false, e.to_string())),
    }
}

fn persist_leaf_result(
    results_dir: &Path,
    task_id: &str,
    row: &Value,
    cur: &mut TaskRunResult,
    cancelled: &Option<Arc<AtomicBool>>,
) {
    if let Err((is_claim_lost, err)) = write_result_or_cancel(results_dir, task_id, row, cancelled) {
        cur.ok = false;
        if is_claim_lost {
            cur.claim_lost = Some(err.clone());
            cur.error_code = Some("claim-lost".to_string());
        } else {
            cur.error_code = Some("persist".to_string());
        }
        cur.output = format!("failed to persist result for '{task_id}': {err}");
    }
}

/// Show the wait in `status`: without these rows a leaf backing off reads as a quiet one.
fn log_retry(results_dir: &Path, id: &str, attempt: usize, max: usize, delay_ms: u64) {
    log_task_state(results_dir, id, "retrying", None);
    let note = format!("retry {attempt}/{max} in {}s", delay_ms / 1000);
    let row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "id": id, "event": "activity", "activity": note });
    let _ = append_run_log(results_dir, &row);
}

/// The worktree a task works in, or builds: an `integrate` step owns its `into` tree.
pub fn tree_name(task: &Value) -> Option<String> {
    task.pointer("/integrate/into")
        .or_else(|| task.get("worktreeName"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Let a leaf that edits write anywhere in its own tree: it may start in a subfolder, and
/// Codex's sandbox otherwise allows only that folder.
fn allow_tree_writes(task: &mut Value, tree: &Path) {
    if task.get("isDigest").and_then(Value::as_bool) == Some(true)
        || !has_write_tools(task.get("allowedTools").and_then(Value::as_str))
    {
        return;
    }
    let root = json!({ "path": tree.to_string_lossy(), "kind": "directory" });
    match task.get_mut("writeRoots").and_then(Value::as_array_mut) {
        Some(roots) => roots.push(root),
        None => task["writeRoots"] = json!([root]),
    }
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
    reset_tree: bool,
    cancelled: Option<Arc<AtomicBool>>,
) -> TaskRunResult {
    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("leaf");
    let mut runner = runner_of(task, cfg);
    let mut effective_task = task.clone();
    let resume = choose_resume(results_dir, task);
    if let Some(sid) = &resume.session_id {
        effective_task["resume"] = json!(sid);
    }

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
        let tree_root = crate::tree_records::tree_root_for(Some(cfg), &governance_io.home);
        let tree_path = crate::tree_records::tree_dir_for(results_dir, wt_name, &tree_root);
        match base_for(bases, &repo, Some(results_dir)) {
            Ok(Some(base_sha)) => {
                let opened = prepare_isolation(&repo, &tree_path, &branch, &base_sha, reset_tree).and_then(|prep| {
                    let top = task.get("checkoutToplevel").and_then(Value::as_str);
                    let cwd = tree_cwd(&prep.path, top, &repo.to_string_lossy())?;
                    Ok((prep, cwd))
                });
                match opened {
                    Ok((prep, cwd)) => {
                        let _ = crate::tree_records::write_tree_record(
                            results_dir,
                            wt_name,
                            &prep.path,
                            &prep.branch,
                            &repo,
                        );
                        if prep.reused {
                            let mut row = json!({
                                "ts": clock::ms_to_iso(clock::now_ms()),
                                "event": "worktree-resume",
                                "id": task_id,
                                "reset": reset_tree,
                                "session": if resume.session_id.is_some() { "resumed" } else { "fresh" },
                            });
                            if let Some(why) = resume.declined {
                                row["declined"] = json!(why);
                            }
                            let _ = append_run_log(results_dir, &row);
                        }
                        effective_task["cwd"] = json!(cwd.to_string_lossy().into_owned());
                        allow_tree_writes(&mut effective_task, &prep.path);
                        prepared_tree = Some((prep.path, prep.branch, prep.base_sha, repo));
                    }
                    Err(e) => {
                        let mut res = TaskRunResult {
                            ok: false,
                            output: format!("worktree setup failed: {e}"),
                            error_code: Some("worktree".to_string()),
                            ..TaskRunResult::default()
                        };
                        let row = res.to_json(task_id, "failed");
                        persist_leaf_result(results_dir, task_id, &row, &mut res, &cancelled);
                        return res;
                    }
                }
            }
            Ok(None) => {}
            Err(e) => {
                let mut res = TaskRunResult {
                    ok: false,
                    output: e,
                    error_code: Some("worktree".to_string()),
                    ..TaskRunResult::default()
                };
                let row = res.to_json(task_id, "failed");
                persist_leaf_result(results_dir, task_id, &row, &mut res, &cancelled);
                return res;
            }
        }
    }

    let mut cursor_guard = if runner == "cursor" {
        let tree = effective_task
            .get("cwd")
            .and_then(Value::as_str)
            .map(Path::new)
            .unwrap_or_else(|| Path::new("."));
        CursorTreeGuard::install(tree, &hook_wrapper_path(plugin_root)).ok()
    } else {
        None
    };

    let raw_prompt = effective_task
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("");
    let expanded = substitute_templates(raw_prompt, dep_results, Some(results_dir));
    let mut prompt = with_leaf_notices(&expanded, &effective_task, cfg, &runner, &[], 0);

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
        if cancelled
            .as_ref()
            .is_some_and(|c| c.load(Ordering::Relaxed))
        {
            break;
        }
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
            carry_session(&mut effective_task, &cur);
            log_retry(results_dir, task_id, rl_tries, max_rl_retries, rl_backoff_ms);
            let sleep = tokio::time::sleep(Duration::from_millis(rl_backoff_ms));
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
            let from = identity_of(&effective_task);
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
            carry_session(&mut effective_task, &cur);
            runner = runner_of(&effective_task, cfg);
            prompt = with_leaf_notices(&expanded, &effective_task, cfg, &runner, &[], 0);
            let _ = append_run_log(
                results_dir,
                &json!({
                    "ts": clock::ms_to_iso(clock::now_ms()),
                    "event": "fallback",
                    "id": task_id,
                    "fromModel": from.model,
                    "fromProvider": from.provider,
                    "toModel": fb,
                    "toProvider": identity_of(&effective_task).provider,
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
    run_leaf_contracts(
        &mut cur,
        task_id,
        &effective_task,
        &task_cwd,
        cfg,
        io,
        plugin_root,
        results_dir,
        governance_io,
        &cancelled,
    )
    .await;

    // Drop Cursor's temporary `.cursor/{hooks,cli}.json` BEFORE the commit gate probes git status.
    drop(cursor_guard.take());

    // 4. Commit gate & worktree collection
    if let Some((tree_path, branch, base_sha, repo)) = prepared_tree {
        if cur.ok && can_edit_files(&effective_task, &runner, cfg) {
            match crate::worktree::measure_uncommitted(&tree_path) {
                Ok(n) if n > 0 => {
                    let had_session = cur.session_id.is_some();
                    if cur.session_id.is_some() {
                        let _reask_guard = if runner == "cursor" {
                            CursorTreeGuard::install(&task_cwd, &hook_wrapper_path(plugin_root)).ok()
                        } else {
                            None
                        };
                        let ask = commit_ask_prompt(Some(n), &[task_id.to_string()]);
                        let (_next, combined) = reask_leaf(
                            &effective_task,
                            &cur,
                            &ask,
                            cfg,
                            io,
                            plugin_root,
                            results_dir,
                            governance_io,
                            cancelled.clone(),
                        )
                        .await;
                        cur = combined;
                    }
                    let after_files = crate::worktree::measure_uncommitted(&tree_path).ok();
                    let commits_ahead = crate::worktree::count_commits_ahead(&tree_path, &base_sha).unwrap_or(0);
                    let reverted = after_files == Some(0) && commits_ahead == 0;
                    if after_files.is_none_or(|c| c > 0) || reverted {
                        cur.ok = false;
                        cur.raw_output = Some(cur.output.clone());
                        cur.error_code = Some(UNCOMMITTED_WORK.to_string());
                        cur.output = uncommitted_failure_message(
                            &branch,
                            after_files,
                            commits_ahead,
                            reverted,
                            false,
                            had_session,
                            &[task_id.to_string()],
                        );
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    cur.ok = false;
                    cur.error_code = Some("worktree".to_string());
                    cur.output = e;
                }
            }
        }
        match collect(&repo, &tree_path, &branch, &base_sha, !cur.ok) {
            Ok(collected) => {
                cur.commits = collected.commits;
                if collected.kept {
                    cur.branch = Some(collected.branch);
                    cur.worktree = Some(collected.path.to_string_lossy().into_owned());
                }
            }
            Err(e) => {
                // Preserve the tree when git probes fail and surface the error.
                cur.branch = Some(branch);
                cur.worktree = Some(tree_path.to_string_lossy().into_owned());
                if cur.ok {
                    cur.ok = false;
                    cur.error_code = Some("worktree".to_string());
                    cur.output = e;
                }
            }
        }
    }

    let state = cur.terminal_state();
    let mut row = cur.to_json(task_id, state);
    row["key"] = json!(crate::task_key::task_key(task));
    row["cwd"] = json!(task_cwd.to_string_lossy().replace('\\', "/"));
    persist_leaf_result(results_dir, task_id, &row, &mut cur, &cancelled);
    cur
}
