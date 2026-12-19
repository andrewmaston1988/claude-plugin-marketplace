use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use crate::config::worktree_branch_prefix;
use crate::discover::{
    discovered_lanes, is_worktree_root, lane_key, repo_from_records, repo_of_worktree,
    repos_of_trees,
};
use crate::fsx;
use crate::git::{git, rev_parse_commit, symbolic_head};
use crate::paths;
use crate::prune::landed::{default_commits, is_swarm_ref, unlanded_count};
use crate::prune::taken::{TakenRecord, taken_key, taken_verdict};
use crate::roots::normalize_for_compare;
use crate::tree_records::TreeRecord;

#[derive(Debug, Clone)]
pub struct BuiltRun {
    pub results_dir: PathBuf,
    pub repos: Vec<String>,
    pub worktrees_kept: Vec<TreeRecord>,
    pub summary: Option<Value>,
}

#[derive(Debug, Clone)]
pub struct PlanRow {
    pub path: Option<String>,
    pub branch: Option<String>,
    pub repo: Option<String>,
    pub bytes: Option<u64>,
    /// `None` means Infinity / unmeasurable.
    pub unlanded: Option<usize>,
    /// `None` means Infinity / unmeasurable.
    pub dirty: Option<usize>,
    pub missing: bool,
    pub unlinked: bool,
    pub entries: Option<usize>,
    pub taken: Option<String>,
}

/// Recursive byte size of a directory tree; missing or unreadable entries count as 0.
pub fn dir_size(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return 0;
    };
    if meta.file_type().is_symlink() {
        return 0;
    }
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|e| dir_size(&e.path()))
        .sum()
}

pub struct PlanResult {
    pub rows: Vec<PlanRow>,
    pub stopped: bool,
}

pub fn repos_from_manifest(dir: &Path) -> Vec<String> {
    let Some(m) = fsx::read_json(&dir.join("manifest.json")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(cwd) = m.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty())
        && seen.insert(cwd.to_string())
    {
        out.push(cwd.to_string());
    }
    if let Some(tasks) = m.get("tasks").and_then(Value::as_array) {
        for t in tasks {
            if let Some(cwd) = t.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty())
                && seen.insert(cwd.to_string())
            {
                out.push(cwd.to_string());
            }
        }
    }
    out
}

fn repo_for_kept_tree(results_dir: &Path, wt: &TreeRecord) -> Option<String> {
    let mut memo = HashMap::new();
    let p = Path::new(&wt.path);
    if !wt.path.is_empty() && is_worktree_root(p, &mut memo) {
        return repo_of_worktree(p);
    }
    let name = wt
        .name
        .as_deref()
        .or_else(|| p.file_name().and_then(|s| s.to_str()));
    repo_from_records(results_dir, name)
}

pub fn run_for_prune(
    dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
) -> Result<BuiltRun, String> {
    let target = paths::clean_absolute(dir);
    let summary_file = target.join("summary.json");
    let summary = if summary_file.exists() {
        let raw = fs::read_to_string(&summary_file)
            .map_err(|e| format!("could not read {}: {e}", summary_file.display()))?;
        let val: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("could not read {}: {e}", summary_file.display()))?;
        Some(val)
    } else {
        None
    };

    let mut kept_with_repo = Vec::new();
    if let Some(arr) = summary
        .as_ref()
        .and_then(|s| s.get("worktreesKept"))
        .and_then(Value::as_array)
    {
        for wt in arr {
            let Some(path) = wt.get("path").and_then(Value::as_str) else {
                continue;
            };
            let mut rec = TreeRecord {
                name: wt.get("name").and_then(Value::as_str).map(str::to_string),
                path: path.to_string(),
                branch: wt.get("branch").and_then(Value::as_str).map(str::to_string),
                repo: wt.get("repo").and_then(Value::as_str).map(str::to_string),
            };
            if rec.repo.is_none() {
                rec.repo = repo_for_kept_tree(&target, &rec);
            }
            kept_with_repo.push(rec);
        }
    }

    let mut seen_repos = HashSet::new();
    let mut repos = Vec::new();
    let mut push_repo = |r: String| {
        if !r.is_empty() && seen_repos.insert(normalize_for_compare(&r)) {
            repos.push(r);
        }
    };
    for wt in &kept_with_repo {
        if let Some(r) = &wt.repo {
            push_repo(r.clone());
        }
    }
    for r in repos_from_manifest(&target) {
        push_repo(r);
    }
    for r in repos_of_trees(&target, cfg, home, extra_legacy_env) {
        push_repo(r);
    }
    if repos.is_empty() {
        return Err(format!("could not resolve the repo for {}", target.display()));
    }
    Ok(BuiltRun {
        results_dir: target,
        repos,
        worktrees_kept: kept_with_repo,
        summary,
    })
}

pub fn checkout_base(path: &Path, repos: &[String], prefix: &str) -> Option<String> {
    let repo_dir = repo_of_worktree(path)?;
    let norm_repo = normalize_for_compare(&repo_dir);
    if !repos.iter().any(|r| normalize_for_compare(r) == norm_repo) {
        return None;
    }
    let head_ref = symbolic_head(path)?;
    if is_swarm_ref(&head_ref, prefix) {
        return None;
    }
    let sha = git(&["rev-parse", "HEAD"], path);
    let sha_s = sha.stdout.trim();
    (sha.status == Some(0) && !sha_s.is_empty()).then(|| sha_s.to_string())
}

fn unlanded_rev_count(cwd: &Path, rev: &str) -> Option<usize> {
    let r = git(&["rev-list", "--count", rev, "--not", "--branches", "--remotes"], cwd);
    (r.status == Some(0))
        .then(|| r.stdout.trim().parse::<usize>().ok())
        .flatten()
}

fn branch_present(repo: &Path, branch: &str) -> Option<bool> {
    let refname = format!("refs/heads/{branch}");
    let r = git(&["show-ref", "--verify", "--quiet", &refname], repo);
    match r.status {
        Some(0) => Some(true),
        Some(1) => Some(false),
        _ => None,
    }
}

fn measure_row(
    path: Option<String>,
    branch: Option<String>,
    repo: Option<String>,
    bytes: Option<u64>,
    missing: bool,
    head: Option<&str>,
    unlinked: bool,
    entries: Option<usize>,
    prefix: &str,
    extra_bases: &[String],
) -> PlanRow {
    if unlinked {
        let Some(ref repo_str) = repo else {
            return PlanRow {
                path,
                branch,
                repo,
                bytes,
                unlanded: None,
                dirty: None,
                missing,
                unlinked: true,
                entries,
                taken: None,
            };
        };
        let repo_p = Path::new(repo_str);
        let unlanded = match branch.as_deref() {
            None => Some(0),
            Some(b) => match branch_present(repo_p, b) {
                Some(true) => unlanded_count(b, repo_p, prefix, extra_bases),
                Some(false) => Some(0),
                None => None,
            },
        };
        return PlanRow {
            path,
            branch,
            repo,
            bytes,
            unlanded,
            dirty: Some(0),
            missing,
            unlinked: true,
            entries,
            taken: None,
        };
    }
    let Some(ref repo_str) = repo else {
        return PlanRow {
            path,
            branch,
            repo,
            bytes,
            unlanded: None,
            dirty: None,
            missing,
            unlinked: false,
            entries,
            taken: None,
        };
    };
    let repo_p = Path::new(repo_str);
    if !repo_p.exists() {
        return PlanRow {
            path,
            branch,
            repo,
            bytes,
            unlanded: None,
            dirty: None,
            missing,
            unlinked: false,
            entries,
            taken: None,
        };
    }
    if missing {
        let unlanded = match branch.as_deref() {
            Some(b) => unlanded_count(b, repo_p, prefix, extra_bases),
            None => head.and_then(|h| unlanded_rev_count(repo_p, h)),
        };
        return PlanRow {
            path,
            branch,
            repo,
            bytes,
            unlanded,
            dirty: Some(0),
            missing: true,
            unlinked: false,
            entries,
            taken: None,
        };
    }
    let unlanded = match branch.as_deref() {
        Some(b) => unlanded_count(b, repo_p, prefix, extra_bases),
        None => path.as_deref().and_then(|p| unlanded_rev_count(Path::new(p), "HEAD")),
    };
    let dirty = match path.as_deref() {
        Some(p) => {
            let status = git(&["status", "--porcelain", "--untracked-files=all"], Path::new(p));
            if status.status == Some(0) {
                Some(status.stdout.lines().filter(|l| !l.is_empty()).count())
            } else {
                None
            }
        }
        None => Some(0),
    };
    PlanRow {
        path,
        branch,
        repo,
        bytes,
        unlanded,
        dirty,
        missing: false,
        unlinked: false,
        entries,
        taken: None,
    }
}

pub fn is_held_back(row: &PlanRow) -> bool {
    row.unlinked && row.entries.is_none_or(|n| n > 0)
}

pub fn is_blocker(row: &PlanRow) -> bool {
    row.unlanded.is_none_or(|n| n > 0) || row.dirty.is_none_or(|n| n > 0) || is_held_back(row)
}

pub fn blockers(rows: &[PlanRow]) -> Vec<&PlanRow> {
    rows.iter().filter(|r| is_blocker(r)).collect()
}

pub fn plan(
    run: &BuiltRun,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
    extra_bases: &[String],
    measure_bytes: bool,
    stop_at_blocker: bool,
    deadline: Instant,
    taken: &HashMap<String, TakenRecord>,
) -> PlanResult {
    let prefix = worktree_branch_prefix(cfg);
    let run_name = run
        .results_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let mut rows = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut seen_branches = HashSet::new();
    let mut default_bases: HashMap<String, Vec<String>> = HashMap::new();
    let mut stopped = false;

    let lanes = discovered_lanes(
        &run.results_dir,
        &run.repos,
        &run.worktrees_kept,
        cfg,
        home,
        extra_legacy_env,
    );

    for found in lanes {
        if stopped || Instant::now() >= deadline {
            stopped = true;
            break;
        }
        let mut row = if let Some(p) = found.path {
            if !seen_paths.insert(normalize_for_compare(&p)) {
                continue;
            }
            let held_back = found.unlinked && found.entries.is_none_or(|n| n > 0);
            let bytes = if measure_bytes {
                Some(if found.missing || held_back {
                    0
                } else {
                    dir_size(Path::new(&p))
                })
            } else {
                None
            };
            measure_row(
                Some(p),
                found.branch,
                found.repo,
                bytes,
                found.missing,
                found.head.as_deref(),
                found.unlinked,
                found.entries,
                prefix,
                extra_bases,
            )
        } else if !found.orphan {
            let (Some(b), Some(r)) = (found.branch, found.repo) else {
                continue;
            };
            if !seen_branches.insert(lane_key(&r, &b)) {
                continue;
            }
            let unlanded = unlanded_count(&b, Path::new(&r), prefix, extra_bases);
            PlanRow {
                path: None,
                branch: Some(b),
                repo: Some(r),
                bytes: measure_bytes.then_some(0),
                unlanded,
                dirty: Some(0),
                missing: false,
                unlinked: false,
                entries: None,
                taken: None,
            }
        } else {
            continue;
        };

        if !run_name.is_empty() && row.unlanded.is_some_and(|n| n > 0) {
            if let (Some(branch), Some(repo)) = (row.branch.as_deref(), row.repo.as_deref()) {
                let k = taken_key(run_name, repo, branch);
                if let Some(rec) = taken.get(&k) {
                    let repo_p = Path::new(repo);
                    let lane_tip = rev_parse_commit(repo_p, branch);
                    let bases = default_bases
                        .entry(normalize_for_compare(repo))
                        .or_insert_with(|| default_commits(repo_p));
                    let verdict = taken_verdict(rec, lane_tip.as_deref(), repo_p, bases);
                    if verdict.landed {
                        row.unlanded = Some(0);
                    } else {
                        row.taken = Some(verdict.reason);
                    }
                }
            }
        }

        let blocked = is_blocker(&row);
        rows.push(row);
        if stop_at_blocker && blocked {
            stopped = true;
            break;
        }
    }

    PlanResult { rows, stopped }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dir_size_sums_nested_files_and_returns_zero_when_missing() {
        let dir = std::env::temp_dir().join(format!("swarm-dirsize-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(dir_size(&dir), 0);
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.bin"), [0u8; 10]).unwrap();
        fs::write(dir.join("sub").join("b.bin"), [0u8; 25]).unwrap();
        assert_eq!(dir_size(&dir), 35);
        let _ = fs::remove_dir_all(&dir);
    }
}
