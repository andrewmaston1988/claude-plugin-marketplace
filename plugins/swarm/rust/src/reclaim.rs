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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::git;
    use crate::temp_dir::swarm_temp_dir;
    use crate::worktree::prepare_isolation;
    use std::fs;
    use std::path::Path;

    fn init_repo(dir: &Path) -> String {
        assert_eq!(git(&["init", "-b", "main"], dir).status, Some(0));
        assert_eq!(git(&["config", "user.email", "t@t.local"], dir).status, Some(0));
        assert_eq!(git(&["config", "user.name", "T"], dir).status, Some(0));
        fs::write(dir.join(".gitignore"), "target/\nnode_modules/\n").unwrap();
        fs::write(dir.join("file.txt"), "base\n").unwrap();
        assert_eq!(git(&["add", "."], dir).status, Some(0));
        assert_eq!(git(&["commit", "-m", "init"], dir).status, Some(0));
        git(&["rev-parse", "HEAD"], dir).stdout.trim().to_string()
    }

    #[test]
    fn reclaim_removes_ignored_dirs_and_preserves_tracked_uncommitted_and_non_worktrees() {
        let tmp = swarm_temp_dir("reclaim-").unwrap();
        let repo = tmp.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let base = init_repo(&repo);

        let main_res = reclaim_tree(&repo, &["target".to_string()]).unwrap();
        assert_eq!(main_res.skipped, Some("not a worktree root"));

        let wt = tmp.join("wt");
        prepare_isolation(&repo, &wt, "swarm/reclaim-test", &base, false).unwrap();
        fs::create_dir_all(wt.join("target/debug")).unwrap();
        fs::write(wt.join("target/debug/bin"), "x".repeat(512)).unwrap();
        fs::create_dir_all(wt.join("pkg/node_modules/a")).unwrap();
        fs::write(wt.join("pkg/node_modules/a/index.js"), "export {};").unwrap();
        fs::create_dir_all(wt.join("target_other")).unwrap();
        fs::write(wt.join("target_other/keep.txt"), "keep").unwrap();
        fs::write(wt.join("file.txt"), "modified uncommitted\n").unwrap();

        let res = reclaim_tree(&wt, &["target".to_string(), "node_modules".to_string()]).unwrap();
        assert_eq!(res.skipped, None);
        assert!(!wt.join("target").exists());
        assert!(!wt.join("pkg/node_modules").exists());
        assert!(wt.join("target_other/keep.txt").exists());
        assert_eq!(fs::read_to_string(wt.join("file.txt")).unwrap(), "modified uncommitted\n");
        assert!(res.bytes >= 512);

        let _ = fs::remove_dir_all(&tmp);
    }
}
