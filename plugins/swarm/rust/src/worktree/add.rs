use std::fs;
use std::path::Path;
use std::thread;
use std::time::Duration;

use crate::clock;
use crate::process;

pub const WORKTREE_ADD_TIMEOUT_MS: u64 = 180_000;

pub fn timeout_message(tree_path: &Path, timeout_ms: u64) -> String {
    format!(
        "git worktree add timed out after {}s for {}",
        timeout_ms / 1_000,
        tree_path.display()
    )
}

/// Port of `addWorktree` (`src/worktree-add.mjs`): retries once on transient lock/timeout
/// after clearing an empty stale lock or half-made directory.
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
    let tree_str = tree_path.to_string_lossy().into_owned();
    let args: Vec<&str> = if existing_branch {
        vec!["worktree", "add", &tree_str, branch]
    } else {
        vec!["worktree", "add", "-b", branch, &tree_str, base_ref]
    };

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
        if out.error.as_deref().is_some_and(|e| e.contains("ETIMEDOUT") || e.contains("timed out")) {
            last_err = timeout_message(tree_path, timeout_ms);
        } else {
            let msg = out.stderr.trim();
            last_err = if msg.is_empty() {
                format!("git worktree add failed (exit {:?})", out.status)
            } else {
                msg.to_string()
            };
        }
        if attempt == 0 {
            // Clear a half-made directory and any 0-byte index.lock before the single retry.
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
            let lock = repo.join(".git").join("index.lock");
            if let Ok(meta) = fs::metadata(&lock)
                && meta.len() == 0
                && crate::fsx::mtime_ms(&lock).is_some_and(|m| clock::now_ms() - m >= 5_000)
            {
                let _ = fs::remove_file(&lock);
            }
            thread::sleep(Duration::from_millis(200));
        }
    }
    Err(last_err)
}
