use std::ffi::OsString;
use std::fs;
use std::path::Path;
use std::thread;
use std::time::Duration;

use crate::error::Error;
use crate::fsx::acquire_file_lock;
use crate::ui;

const MIGRATE_LOCK: &str = ".migrate.lock";
const RETRIES: usize = 5;
const RETRY_MS: u64 = 100;

fn rename_retry(from: &Path, to: &Path) -> Result<(), Error> {
    for attempt in 0..=RETRIES {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                if attempt >= RETRIES {
                    return Err(Error::with_code(
                        format!(
                            "could not rename {} -> {} ({e}) — a reader still holds it; re-run swarm migrate-home.",
                            from.display(),
                            to.display()
                        ),
                        1,
                    ));
                }
                thread::sleep(Duration::from_millis(RETRY_MS));
            }
        }
    }
    Ok(())
}

fn prune_empty(dir: &Path) {
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                prune_empty(&entry.path());
            }
        }
    }
    let _ = fs::remove_dir(dir);
}

fn move_dir_tree(src: &Path, dest: &Path) -> Result<String, Error> {
    if !src.exists() {
        return Ok("already migrated".to_string());
    }
    if !dest.exists() {
        rename_retry(src, dest)?;
        return Ok("renamed".to_string());
    }
    let mut skipped = Vec::new();
    if let Ok(projects) = fs::read_dir(src) {
        for project in projects.flatten() {
            let from = project.path();
            if !from.is_dir() {
                continue;
            }
            let to = dest.join(project.file_name());
            if !to.exists() {
                rename_retry(&from, &to)?;
                continue;
            }
            if let Ok(runs) = fs::read_dir(&from) {
                for run in runs.flatten() {
                    let src_run = run.path();
                    if !src_run.is_dir() {
                        continue;
                    }
                    let dest_run = to.join(run.file_name());
                    if !dest_run.exists() {
                        rename_retry(&src_run, &dest_run)?;
                    } else {
                        skipped.push(src_run.display().to_string());
                    }
                }
            }
            prune_empty(&from);
        }
    }
    prune_empty(src);
    if skipped.is_empty() {
        Ok("merged".to_string())
    } else {
        Ok(format!("merged ({} colliding dir(s) kept in legacy root: {})", skipped.len(), skipped.join(", ")))
    }
}

/// Native `swarm migrate-home`.
/// Moves legacy `<home>/runs/` -> `<home>/output/` and `<home>/worktrees/` -> `<home>/.worktrees/`
/// under `<home>/.migrate.lock`.
pub fn run(_argv: &[OsString], _plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let lock_path = state_dir.join(MIGRATE_LOCK);
    let _guard = acquire_file_lock(&lock_path, 5_000)
        .map_err(|e| Error::with_code(format!("migrate-home: could not acquire lock: {e}"), 1))?;

    let runs_status = move_dir_tree(&state_dir.join("runs"), &state_dir.join("output"))?;
    let trees_status = move_dir_tree(&state_dir.join("worktrees"), &state_dir.join(".worktrees"))?;
    ui::out(&format!("migrate-home: runs -> output ({runs_status})"));
    ui::out(&format!("migrate-home: worktrees -> .worktrees ({trees_status})"));
    Ok(0)
}
