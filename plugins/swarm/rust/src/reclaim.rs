use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

use crate::clock;
use crate::git::git;
use crate::prune::plan::dir_size;
use crate::results::log::append_run_log;
use crate::tree_records::list_tree_records;

#[derive(Debug, Clone, Default)]
pub struct ReclaimResult {
    pub removed: Vec<(PathBuf, u64)>,
    pub bytes: u64,
    pub failures: Vec<String>,
    pub skipped: Option<&'static str>,
}

fn is_linked_worktree(tree: &Path) -> bool {
    let dot_git = tree.join(".git");
    dot_git.is_file()
}

/// Port of `reclaimTree` (`src/reclaim.mjs:20-61`).
pub fn reclaim_tree(tree_path: &Path, names: &[String]) -> Result<ReclaimResult, String> {
    if names.is_empty() || !tree_path.exists() {
        return Ok(ReclaimResult::default());
    }
    if !is_linked_worktree(tree_path) {
        return Ok(ReclaimResult {
            skipped: Some("not a worktree root"),
            ..ReclaimResult::default()
        });
    }
    let listing = git(
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
        tree_path,
    );
    if listing.status != Some(0) {
        return Err(format!(
            "could not list ignored paths in {}: {}",
            tree_path.display(),
            listing.stderr.trim()
        ));
    }
    let mut removed = Vec::new();
    let mut total = 0u64;
    let mut failures = Vec::new();
    for entry in listing.stdout.split('\0') {
        let Some(rel) = entry.strip_suffix('/') else {
            continue;
        };
        let base = rel.rsplit('/').next().unwrap_or("");
        if !names.iter().any(|n| n == base) {
            continue;
        }
        if Path::new(rel).components().any(|c| {
            matches!(
                c,
                std::path::Component::ParentDir
                    | std::path::Component::RootDir
                    | std::path::Component::Prefix(_)
            )
        }) {
            continue;
        }
        let full = crate::paths::resolve_from(tree_path, rel);
        if !crate::roots::is_under_root(&full.to_string_lossy(), &tree_path.to_string_lossy()) {
            continue;
        }
        let bytes = dir_size(&full);
        match fs::remove_dir_all(&full) {
            Ok(()) => {
                total = total.saturating_add(bytes);
                removed.push((full, bytes));
            }
            Err(e) => failures.push(format!("{}: {e}", full.display())),
        }
    }
    Ok(ReclaimResult {
        removed,
        bytes: total,
        failures,
        skipped: None,
    })
}

/// Port of `runEndCleanup` (`src/reclaim.mjs:85-106`).
pub fn run_end_cleanup(results_dir: &Path, cfg: &Value, skip_reclaim: bool) {
    if skip_reclaim {
        return;
    }
    let names: Vec<String> = cfg
        .get("reclaimDirs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if names.is_empty() {
        return;
    }
    for rec in list_tree_records(results_dir) {
        let tree_path = Path::new(&rec.path);
        if !tree_path.exists() {
            continue;
        }
        match reclaim_tree(tree_path, &names) {
            Ok(res) => {
                if !res.removed.is_empty() {
                    let paths: Vec<String> = res
                        .removed
                        .iter()
                        .map(|(p, _)| p.to_string_lossy().into_owned())
                        .collect();
                    let _ = append_run_log(
                        results_dir,
                        &json!({
                            "ts": clock::ms_to_iso(clock::now_ms()),
                            "event": "reclaimed",
                            "name": rec.name,
                            "path": rec.path,
                            "bytes": res.bytes,
                            "removed": paths,
                        }),
                    );
                }
                if !res.failures.is_empty() {
                    let _ = append_run_log(
                        results_dir,
                        &json!({
                            "ts": clock::ms_to_iso(clock::now_ms()),
                            "event": "reclaim-failed",
                            "name": rec.name,
                            "path": rec.path,
                            "reason": res.failures.join("; "),
                        }),
                    );
                }
            }
            Err(reason) => {
                let _ = append_run_log(
                    results_dir,
                    &json!({
                        "ts": clock::ms_to_iso(clock::now_ms()),
                        "event": "reclaim-failed",
                        "name": rec.name,
                        "path": rec.path,
                        "reason": reason,
                    }),
                );
            }
        }
    }
}
