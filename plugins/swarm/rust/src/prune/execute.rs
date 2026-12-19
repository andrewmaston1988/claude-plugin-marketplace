use std::collections::HashMap;
use std::fs;
use std::path::Path;

use serde_json::Value;

use crate::discover::run_scratch_dir;
use crate::git::git;
use crate::paths;
use crate::process::ShellOutput;
use crate::prune::plan::PlanRow;
use crate::roots::{is_under_root, normalize_for_compare};
use crate::tree_records::{list_tree_records, tree_record_path, tree_roots_for};

const INITIALIZING_LOCK: &str = "initializing";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchState {
    Present,
    Absent,
    Unknown,
}

pub fn branch_state(repo: &Path, branch: &str) -> BranchState {
    let refname = format!("refs/heads/{branch}");
    let r = git(&["show-ref", "--verify", "--quiet", &refname], repo);
    match r.status {
        Some(0) => BranchState::Present,
        Some(1) => BranchState::Absent,
        _ => BranchState::Unknown,
    }
}

pub fn gone(row: &PlanRow) -> bool {
    if let Some(p) = &row.path {
        return !Path::new(p).exists();
    }
    let Some(repo) = &row.repo else {
        return false;
    };
    let repo_p = Path::new(repo);
    if !repo_p.exists() {
        return false;
    }
    let Some(branch) = &row.branch else {
        return false;
    };
    branch_state(repo_p, branch) == BranchState::Absent
}

pub fn work_counts(row: &PlanRow) -> Vec<String> {
    let mut parts = Vec::new();
    match row.unlanded {
        None => parts.push("unlanded commits unmeasurable".to_string()),
        Some(n) if n > 0 => {
            parts.push(format!("{n} unlanded commit{}", if n == 1 { "" } else { "s" }))
        }
        _ => {}
    }
    match row.dirty {
        None => parts.push("working tree status unmeasurable".to_string()),
        Some(n) if n > 0 => parts.push(format!(
            "{n} uncommitted change{}",
            if n == 1 { "" } else { "s" }
        )),
        _ => {}
    }
    parts
}

pub fn format_prune(rows: &[&PlanRow], dry_run: bool) -> String {
    let mut lines = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut trees = 0usize;
    let mut branches_only = 0usize;
    for r in rows {
        let b = r.bytes.unwrap_or(0);
        total_bytes = total_bytes.saturating_add(b);
        let gb = b as f64 / (1024.0 * 1024.0 * 1024.0);
        let label = r.path.as_deref().unwrap_or("(branch only)");
        let branch = r.branch.as_deref().unwrap_or("(detached)");
        lines.push(format!("  {label}  {gb:.2} GB  {branch}"));
        if r.path.is_some() {
            trees += 1;
        } else if r.branch.is_some() {
            branches_only += 1;
        }
    }
    let verb = if dry_run { "would free" } else { "freed" };
    let total_gb = total_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
    let mut parts = Vec::new();
    if trees > 0 {
        parts.push(format!("{trees} worktree{}", if trees == 1 { "" } else { "s" }));
    }
    if branches_only > 0 {
        parts.push(format!(
            "{branches_only} branch{}",
            if branches_only == 1 { "" } else { "es" }
        ));
    }
    lines.push(format!("{verb} {total_gb:.2} GB across {}", parts.join(" and ")));
    lines.join("\n")
}

fn git_err(r: &ShellOutput) -> String {
    let err = r.stderr.trim();
    if !err.is_empty() {
        return err.to_string();
    }
    let out = r.stdout.trim();
    if !out.is_empty() {
        return out.to_string();
    }
    format!("git exited {:?}", r.status)
}

fn with_unlock_hint(reason: String, lock: Option<Option<&str>>, path: &str) -> String {
    let Some(Some(why_raw)) = lock else {
        return reason;
    };
    let why = if why_raw.is_empty() {
        "no reason recorded".to_string()
    } else {
        format!("lock reason: {why_raw}")
    };
    format!(
        "{reason}\n  the tree is locked ({why}) — git worktree unlock \"{path}\" frees it, if you mean to"
    )
}

fn read_worktree_locks(repo: &Path) -> Option<HashMap<String, Option<String>>> {
    let r = git(&["worktree", "list", "--porcelain"], repo);
    if r.status != Some(0) {
        return None;
    }
    let mut map: HashMap<String, Option<String>> = HashMap::new();
    let mut cur_path: Option<String> = None;
    let mut cur_lock: Option<String> = None;
    for line in r.stdout.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            if let Some(p) = cur_path.take() {
                map.insert(normalize_for_compare(&p), cur_lock.take());
            }
            cur_path = Some(
                paths::clean_absolute(Path::new(rest.trim()))
                    .to_string_lossy()
                    .into_owned(),
            );
            cur_lock = None;
        } else if line == "locked" {
            cur_lock = Some(String::new());
        } else if let Some(why) = line.strip_prefix("locked ") {
            cur_lock = Some(why.trim().to_string());
        }
    }
    if let Some(p) = cur_path {
        map.insert(normalize_for_compare(&p), cur_lock);
    }
    Some(map)
}

fn clear_unlinked(row: &PlanRow) -> Vec<String> {
    let mut failed = Vec::new();
    if let Some(repo) = &row.repo {
        let repo_p = Path::new(repo);
        if repo_p.exists() {
            let pruned = git(&["worktree", "prune"], repo_p);
            if pruned.status != Some(0) {
                failed.push(git_err(&pruned));
            }
        }
    }
    if let Some(path) = &row.path {
        match fs::remove_dir(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                failed.push(format!("could not clear {path}: {e}"));
                return failed;
            }
        }
    }
    if let (Some(branch), Some(repo)) = (&row.branch, &row.repo) {
        let repo_p = Path::new(repo);
        if repo_p.exists() {
            match branch_state(repo_p, branch) {
                BranchState::Absent => {}
                BranchState::Unknown => {
                    failed.push(format!("could not read the state of branch {branch}"));
                }
                BranchState::Present => {
                    let del = git(&["branch", "-D", branch], repo_p);
                    if del.status != Some(0) {
                        failed.push(git_err(&del));
                    }
                }
            }
        }
    }
    failed
}

fn remove_empty_tree_parents(
    results_dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
) {
    for root in tree_roots_for(cfg, home, extra_legacy_env) {
        let Some(run_dir) = run_scratch_dir(results_dir, &root) else {
            continue;
        };
        let root_s = root.to_string_lossy();
        let run_s = run_dir.to_string_lossy();
        if normalize_for_compare(&run_s) == normalize_for_compare(&root_s)
            || !is_under_root(&run_s, &root_s)
        {
            continue;
        }
        if fs::remove_dir(&run_dir).is_err() {
            continue;
        }
        if let Some(proj_dir) = run_dir.parent() {
            let proj_s = proj_dir.to_string_lossy();
            if normalize_for_compare(&proj_s) != normalize_for_compare(&root_s)
                && is_under_root(&proj_s, &root_s)
            {
                let _ = fs::remove_dir(proj_dir);
            }
        }
    }
}

/// Destroy approved rows (worktree then branch, drop tree record, prune empty scratch parents).
/// Returns `(row_index, reason)` for every row git or fs refused to remove.
pub fn execute_prune(
    rows: &[&PlanRow],
    results_dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
) -> Vec<(usize, String)> {
    let records = list_tree_records(results_dir);
    let mut failed: Vec<(usize, String)> = Vec::new();
    let mut lock_cache: HashMap<String, Option<HashMap<String, Option<String>>>> = HashMap::new();

    let mut lock_of = |repo: &str, path: &str| -> Option<Option<String>> {
        let key = normalize_for_compare(repo);
        let entry = lock_cache
            .entry(key)
            .or_insert_with(|| read_worktree_locks(Path::new(repo)));
        let map = entry.as_ref()?;
        Some(map.get(&normalize_for_compare(path)).cloned().flatten())
    };

    let drop_record = |path: &str| {
        if Path::new(path).exists() {
            return;
        }
        let target_norm = normalize_for_compare(path);
        for rec in &records {
            if normalize_for_compare(&rec.path) == target_norm
                && let Some(name) = rec.name.as_deref()
            {
                let _ = fs::remove_file(tree_record_path(results_dir, name));
            }
        }
    };

    for (idx, row) in rows.iter().enumerate() {
        if row.path.is_some() && row.unlinked {
            for reason in clear_unlinked(row) {
                failed.push((idx, reason));
            }
            if let Some(p) = &row.path {
                drop_record(p);
            }
            continue;
        }
        let Some(path) = &row.path else {
            if let (Some(branch), Some(repo)) = (&row.branch, &row.repo) {
                let repo_p = Path::new(repo);
                if repo_p.exists() {
                    let del = git(&["branch", "-D", branch], repo_p);
                    if del.status != Some(0) {
                        failed.push((idx, git_err(&del)));
                    }
                }
            }
            continue;
        };

        let Some(repo) = row.repo.as_deref().filter(|r| Path::new(r).exists()) else {
            failed.push((
                idx,
                format!("refusing to remove {path}: repository cannot be verified on disk"),
            ));
            continue;
        };
        let repo_p = Path::new(repo);
        if row.missing {
            let rm = git(&["worktree", "remove", "-f", "-f", path], repo_p);
            if rm.status != Some(0) {
                failed.push((idx, git_err(&rm)));
                continue;
            }
        } else {
            let lock = lock_of(repo, path);
            let is_init = lock.as_ref().and_then(|o| o.as_deref()) == Some(INITIALIZING_LOCK);
            let rm = if is_init {
                git(&["worktree", "remove", "-f", "-f", path], repo_p)
            } else {
                git(&["worktree", "remove", "--force", path], repo_p)
            };
            if rm.status != Some(0) {
                let lock_ref = lock.as_ref().map(|o| o.as_deref());
                failed.push((idx, with_unlock_hint(git_err(&rm), lock_ref, path)));
                continue;
            }
        }
        let mut branch_ok = true;
        if let Some(branch) = &row.branch {
            let del = git(&["branch", "-D", branch], repo_p);
            if del.status != Some(0) {
                failed.push((idx, git_err(&del)));
                branch_ok = false;
            }
        }
        if branch_ok {
            drop_record(path);
        }
    }

    remove_empty_tree_parents(results_dir, cfg, home, extra_legacy_env);
    failed
}
