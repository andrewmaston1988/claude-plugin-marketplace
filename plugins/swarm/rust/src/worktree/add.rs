use std::fs;
use std::path::Path;
use std::thread;
use std::time::Duration;

use crate::process;

pub const WORKTREE_ADD_TIMEOUT_MS: u64 = 180_000;

pub fn timeout_message(tree_path: &Path, timeout_ms: u64) -> String {
    format!(
        "git worktree add timed out after {}s for {}",
        timeout_ms / 1_000,
        tree_path.display()
    )
}

fn is_recoverable_add_error(msg: &str, timed_out: bool) -> bool {
    if timed_out {
        return true;
    }
    let lower = msg.to_ascii_lowercase();
    lower.contains("index.lock")
        || lower.contains("cannot lock ref")
        || lower.contains("unable to create")
        || lower.contains("resource temporarily unavailable")
}

/// Port of `addWorktree` (`src/worktree-add.mjs`): retries once on transient lock/timeout
/// after cleaning only a directory created by this attempt (never touching pre-existing
/// directories or shared git locks).
pub fn add_worktree(
    repo: &Path,
    tree_path: &Path,
    branch: &str,
    base_ref: &str,
    existing_branch: bool,
    timeout_ms: u64,
) -> Result<(), String> {
    if let Some(parent) = tree_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir worktree parent: {e}"))?;
    }
    let existed_before = tree_path.exists();
    let tree_str = tree_path.to_string_lossy().into_owned();
    let mut args: Vec<&str> = vec![
        "-c",
        "filter.lfs.smudge=",
        "-c",
        "filter.lfs.process=",
        "-c",
        "filter.lfs.required=false",
        "worktree",
        "add",
    ];
    if existing_branch {
        args.push(&tree_str);
        args.push(branch);
    } else {
        args.push("-b");
        args.push(branch);
        args.push(&tree_str);
        args.push(base_ref);
    }

    let mut last_err = String::new();
    for attempt in 0..2 {
        let out = process::run(
            "git",
            &args,
            Some(repo),
            Some(Duration::from_millis(timeout_ms)),
        );
        if out.status == Some(0) {
            return Ok(());
        }
        let timed_out = out
            .error
            .as_deref()
            .is_some_and(|e| e.contains("ETIMEDOUT") || e.contains("timed out"));
        if timed_out {
            last_err = timeout_message(tree_path, timeout_ms);
        } else {
            let msg = out.stderr.trim();
            last_err = if msg.is_empty() {
                format!("git worktree add failed (exit {:?})", out.status)
            } else {
                msg.to_string()
            };
        }
        if attempt == 0 && is_recoverable_add_error(&last_err, timed_out) {
            if !existed_before && tree_path.exists() {
                let _ = process::run(
                    "git",
                    &["worktree", "remove", "--force", &tree_str],
                    Some(repo),
                    Some(Duration::from_secs(30)),
                );
                let _ = fs::remove_dir_all(tree_path);
                let _ = process::run(
                    "git",
                    &["worktree", "prune"],
                    Some(repo),
                    Some(Duration::from_secs(30)),
                );
            }
            thread::sleep(Duration::from_millis(200));
            continue;
        }
        break;
    }
    Err(last_err)
}
