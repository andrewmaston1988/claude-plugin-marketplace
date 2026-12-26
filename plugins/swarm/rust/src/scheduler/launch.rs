use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::clock;
use crate::governance::GovernanceIo;
use crate::invocation::{CursorTreeGuard, hook_wrapper_path};
use crate::io::Io;
use crate::results::lock::LockError;
use crate::results::log::append_run_log;
use crate::results::store::{read_result, write_result};
use crate::run_bases::base_for;
use crate::runner::runner_of;
use crate::scheduler::commit_gate::{
    UNCOMMITTED_WORK, can_edit_files, commit_ask_prompt, uncommitted_failure_message,
};
use crate::scheduler::contract::{
    needs_only_correction, reask_leaf, run_corrective, run_leaf_contracts,
};
use crate::dispatch::TREE_ROOT_FIELD;
use crate::scheduler::classify::stored_reset;
use crate::scheduler::retry::run_with_retries;
use crate::scheduler::session::choose_resume;
use crate::worktree::cwd::tree_cwd;
use crate::scheduler::run_task::{TaskRunResult, substitute_templates};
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

/// The worktree a task works in, or builds: an `integrate` step owns its `into` tree.
pub fn tree_name(task: &Value) -> Option<String> {
    task.pointer("/integrate/into")
        .or_else(|| task.get("worktreeName"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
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
    cold: bool,
    owns_tree: bool,
    group_members: Vec<String>,
    cancelled: Option<Arc<AtomicBool>>,
) -> TaskRunResult {
    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("leaf");
    // A finished leaf (not cold: no --force, not named by or below --redo) keeps its ok result
    // if this attempt meets its provider's limit.
    let prior = (!cold).then(|| read_result(results_dir, task_id)).flatten();
    let keep_prior = prior
        .as_ref()
        .is_some_and(|p| crate::task_key::answered(p, task));
    // The prompt names the output directory; it must exist when the leaf starts.
    if let Some(out_dir) = task
        .get("outputDir")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        && let Err(e) = std::fs::create_dir_all(out_dir)
    {
        let mut res = TaskRunResult {
            ok: false,
            output: format!("outputDir setup failed: {e}"),
            error_code: Some("outputDir".to_string()),
            ..TaskRunResult::default()
        };
        let row = res.to_json(task_id, &crate::task_state::TaskState::Failed);
        persist_leaf_result(results_dir, task_id, &row, &mut res, &cancelled);
        return res;
    }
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
                        effective_task[TREE_ROOT_FIELD] = json!(prep.path.to_string_lossy());
                        prepared_tree = Some((prep.path, prep.branch, prep.base_sha, repo));
                    }
                    Err(e) => {
                        let mut res = TaskRunResult {
                            ok: false,
                            output: format!("worktree setup failed: {e}"),
                            error_code: Some("worktree".to_string()),
                            ..TaskRunResult::default()
                        };
                        let row = res.to_json(task_id, &crate::task_state::TaskState::Failed);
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
                let row = res.to_json(task_id, &crate::task_state::TaskState::Failed);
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
    let cap = crate::config::result_inline_cap(cfg);
    let sub = substitute_templates(raw_prompt, dep_results, Some(results_dir), cap);
    let prompt_truncations: Vec<Value> = sub
        .truncations
        .iter()
        .map(|t| {
            let mut row = t.clone();
            row["kind"] = json!("prompt");
            row["id"] = json!(task_id);
            row
        })
        .collect();
    // The cut is loud on every rail: the leaf's own row, the run log, and the closing block.
    for t in &prompt_truncations {
        let _ = append_run_log(
            results_dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "truncate-prompt",
                "id": t.get("id").cloned().unwrap_or(Value::Null),
                "depId": t.get("depId").cloned().unwrap_or(Value::Null),
                "kept": t.get("kept").cloned().unwrap_or(Value::Null),
                "total": t.get("total").cloned().unwrap_or(Value::Null),
            }),
        );
    }
    let task_cwd = PathBuf::from(
        effective_task
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("."),
    );

    // An uncommitted-work failure whose edits have since gone has nothing left to commit.
    let work_remains = |p: &Value| {
        p.get("errorCode").and_then(Value::as_str) != Some(UNCOMMITTED_WORK)
            || prepared_tree.as_ref().is_some_and(|(path, _, base, _)| {
                crate::worktree::measure_uncommitted(path).is_ok_and(|n| n > 0)
                    || crate::worktree::count_commits_ahead(path, base).is_ok_and(|n| n > 0)
            })
    };
    let to_correct = prior.as_ref().filter(|p| {
        needs_only_correction(p, task, resume.session_id.as_deref()) && work_remains(p)
    });

    // 2. Run + retry/fallback ladder, then 3. the ordered leaf contract: schema -> citations ->
    // coverage -> check. A finished answer that only broke a rule goes straight to the contract.
    let mut cur = if let Some(prior) = to_correct {
        run_corrective(
            &effective_task,
            prior,
            &task_cwd,
            cfg,
            io,
            plugin_root,
            results_dir,
            governance_io,
            &cancelled,
        )
        .await
    } else {
        let mut cur = run_with_retries(
            &mut effective_task,
            &sub.text,
            task_id,
            cfg,
            io,
            plugin_root,
            results_dir,
            governance_io,
            &cancelled,
            keep_prior,
        )
        .await;
        // A fallback may have changed the model, and with it the runner.
        runner = runner_of(&effective_task, cfg);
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
        cur
    };
    cur.prompt_truncations = prompt_truncations;
    if cur.quota_hit && cur.quota_resets_at.is_none() {
        cur.quota_resets_at = cur.provider.as_deref().and_then(|p| {
            let read = crate::cli::usage_cmd::read_all_provider_usage(cfg, &governance_io.home, Some(p), false);
            read.first().and_then(stored_reset)
        });
    }

    // Drop Cursor's temporary `.cursor/{hooks,cli}.json` BEFORE the commit gate probes git status.
    drop(cursor_guard.take());

    // 4. Commit gate & worktree collection. Only the tree's last member sees its final
    // state; an earlier member leaves the tree for its successor and still records where.
    if let Some((tree_path, branch, base_sha, repo)) = prepared_tree {
        if !owns_tree {
            cur.branch = Some(branch);
            cur.worktree = Some(tree_path.to_string_lossy().into_owned());
        } else {
            let member_ids = if group_members.is_empty() {
                vec![task_id.to_string()]
            } else {
                group_members
            };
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
                            let ask = commit_ask_prompt(Some(n), &member_ids);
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
                                &member_ids,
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
    }

    // The attempt met its provider's limit, but this leaf had already finished: its answer
    // stands, it stays marked stale, and the result file is not replaced.
    if keep_prior && !cur.ok && (cur.quota_hit || cur.rate_limited) {
        let attempt_state = cur.terminal_state();
        let _ = append_run_log(
            results_dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "kept-ok-on-quota",
                "id": task_id,
                "state": attempt_state,
            }),
        );
        if let Some(prior) = prior {
            let mut kept = cur;
            kept.kept_on_quota = kept.quota_hit.then(|| kept.output.clone());
            kept.ok = true;
            kept.error_code = None;
            kept.stop_reason = None;
            kept.quota_hit = false;
            kept.quota_resets_at = None;
            kept.rate_limited = false;
            kept.output = prior.get("output").and_then(Value::as_str).unwrap_or("").to_string();
            kept.raw_output = prior.get("rawOutput").and_then(Value::as_str).map(str::to_string);
            kept.output_json = prior.get("outputJson").cloned();
            kept.session_id =
                prior.get("sessionId").and_then(Value::as_str).map(str::to_string);
            kept.citations = prior.get("citations").cloned();
            kept.coverage = prior.get("coverage").cloned();
            kept.api_key_source =
                prior.get("apiKeySource").and_then(Value::as_str).map(str::to_string);
            if let Some(b) = prior.get("branch").and_then(Value::as_str) {
                kept.branch = Some(b.to_string());
            }
            if let Some(w) = prior.get("worktree").and_then(Value::as_str) {
                kept.worktree = Some(w.to_string());
            }
            return kept;
        }
    }

    let state = cur.terminal_state();
    let mut row = cur.to_json(task_id, &state);
    row["key"] = json!(crate::task_key::task_key(task));
    row["cwd"] = json!(task_cwd.to_string_lossy().replace('\\', "/"));
    persist_leaf_result(results_dir, task_id, &row, &mut cur, &cancelled);
    cur
}
