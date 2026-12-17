pub mod git_trees;

pub use git_trees::{
    is_unlinked, is_worktree_root, registered_for_run, repo_from_records, repo_of_worktree,
    repos_of_trees, tree_facts, worktree_list, entry_count,
};

use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::worktree_branch_prefix;
use crate::git::git;
use crate::paths;
use crate::roots::normalize_for_compare;
use crate::sha256;
use crate::tree_records::{
    TreeRecord, legacy_tree_dirs, list_tree_records, run_tail, tree_roots_for,
};

#[derive(Debug, Clone)]
pub struct DiscoveredLane {
    pub path: Option<String>,
    pub branch: Option<String>,
    pub repo: Option<String>,
    pub missing: bool,
    pub head: Option<String>,
    pub orphan: bool,
    pub unlinked: bool,
    pub entries: Option<usize>,
}

pub fn run_scratch_dir(results_dir: &Path, tree_root: &Path) -> Option<PathBuf> {
    let (project, run) = run_tail(results_dir)?;
    Some(tree_root.join(project).join(run))
}

pub fn lane_key(repo: &str, branch: &str) -> String {
    format!("{}\n{branch}", normalize_for_compare(repo))
}

/// Port of `heldTrees` from `src/prune-discover.mjs:130-149`.
pub fn held_trees(
    results_dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
) -> Vec<TreeRecord> {
    let mut out: Vec<TreeRecord> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let mut add = |rec: TreeRecord| {
        let p = Path::new(&rec.path);
        if !p.exists() {
            return;
        }
        let abs = paths::clean_absolute(p);
        let abs_str = abs.to_string_lossy().into_owned();
        if seen.insert(normalize_for_compare(&abs_str)) {
            out.push(TreeRecord {
                path: abs_str,
                ..rec
            });
        }
    };

    for rec in list_tree_records(results_dir) {
        add(rec);
    }

    for root in tree_roots_for(cfg, home, extra_legacy_env) {
        if let Some(scratch) = run_scratch_dir(results_dir, &root) {
            if let Ok(entries) = fs::read_dir(&scratch) {
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        add(TreeRecord {
                            name: None,
                            path: entry.path().to_string_lossy().into_owned(),
                            branch: None,
                            repo: None,
                        });
                    }
                }
            }
        }
    }

    for rec in legacy_tree_dirs(results_dir) {
        add(rec);
    }

    out
}

fn run_scope_key(results_dir: &Path) -> String {
    let norm = normalize_for_compare(&paths::clean_absolute(results_dir).to_string_lossy());
    sha256::prefix(norm.as_bytes())
}

pub fn discovered_lanes(
    results_dir: &Path,
    repos: &[String],
    worktrees_kept: &[TreeRecord],
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
) -> Vec<DiscoveredLane> {
    let prefix = worktree_branch_prefix(cfg);
    let mut out = Vec::new();
    let mut seen_trees = HashSet::new();
    let mut seen_lanes = HashSet::new();
    let mut link_memo = HashMap::new();
    let mut list_memo = HashMap::new();

    let mut push_lane = |lane: DiscoveredLane| {
        if !lane.orphan {
            if let (Some(r), Some(b)) = (lane.repo.as_deref(), lane.branch.as_deref()) {
                seen_lanes.insert(lane_key(r, b));
            }
        }
        out.push(lane);
    };

    let repo_for = |repo: Option<&str>, name: Option<&str>| -> Option<String> {
        repo.map(str::to_string)
            .or_else(|| repo_from_records(results_dir, name))
            .or_else(|| (repos.len() == 1).then(|| repos[0].clone()))
    };

    for wt in worktrees_kept {
        let p = Path::new(&wt.path);
        let on_disk = p.exists();
        if on_disk && !seen_trees.insert(normalize_for_compare(&wt.path)) {
            continue;
        }
        let worth = wt.repo.as_deref().is_none_or(|r| Path::new(r).exists());
        if on_disk && worth && is_unlinked(p, &mut link_memo) {
            push_lane(DiscoveredLane {
                path: Some(wt.path.clone()),
                branch: wt.branch.clone(),
                repo: repo_for(wt.repo.as_deref(), wt.name.as_deref()),
                missing: false,
                head: None,
                orphan: false,
                unlinked: true,
                entries: entry_count(p),
            });
            continue;
        }
        push_lane(DiscoveredLane {
            path: on_disk.then(|| wt.path.clone()),
            branch: wt.branch.clone(),
            repo: wt.repo.clone(),
            missing: false,
            head: None,
            orphan: !on_disk,
            unlinked: false,
            entries: None,
        });
    }

    for t in held_trees(results_dir, cfg, home, extra_legacy_env) {
        let p = Path::new(&t.path);
        if !p.exists() || !seen_trees.insert(normalize_for_compare(&t.path)) {
            continue;
        }
        let worth = t.repo.as_deref().is_none_or(|r| Path::new(r).exists());
        if worth && is_unlinked(p, &mut link_memo) {
            let name = t
                .name
                .as_deref()
                .or_else(|| p.file_name().and_then(|s| s.to_str()));
            push_lane(DiscoveredLane {
                path: Some(t.path.clone()),
                branch: t.branch.clone(),
                repo: repo_for(t.repo.as_deref(), name),
                missing: false,
                head: None,
                orphan: false,
                unlinked: true,
                entries: entry_count(p),
            });
            continue;
        }
        let (repo, branch) = match (t.repo.clone(), t.branch.clone()) {
            (Some(r), Some(b)) => (r, Some(b)),
            _ => match tree_facts(p, &mut link_memo) {
                Some((r, b)) => (r, t.branch.clone().or(b)),
                None => continue,
            },
        };
        push_lane(DiscoveredLane {
            path: Some(t.path),
            branch,
            repo: Some(repo),
            missing: false,
            head: None,
            orphan: false,
            unlinked: false,
            entries: None,
        });
    }

    for repo in repos {
        let repo_path = Path::new(repo);
        if !repo_path.exists() {
            continue;
        }
        for reg in registered_for_run(
            repo_path,
            results_dir,
            cfg,
            home,
            extra_legacy_env,
            &mut list_memo,
        ) {
            if !seen_trees.insert(normalize_for_compare(&reg.path)) {
                continue;
            }
            let p = Path::new(&reg.path);
            if !p.exists() {
                push_lane(DiscoveredLane {
                    path: Some(reg.path),
                    branch: reg.branch,
                    repo: Some(repo.clone()),
                    missing: true,
                    head: reg.head,
                    orphan: false,
                    unlinked: false,
                    entries: None,
                });
                continue;
            }
            if is_unlinked(p, &mut link_memo) {
                let entries = entry_count(p);
                push_lane(DiscoveredLane {
                    path: Some(reg.path),
                    branch: reg.branch,
                    repo: Some(repo.clone()),
                    missing: false,
                    head: None,
                    orphan: false,
                    unlinked: true,
                    entries,
                });
                continue;
            }
            push_lane(DiscoveredLane {
                path: Some(reg.path),
                branch: reg.branch,
                repo: Some(repo.clone()),
                missing: false,
                head: reg.head,
                orphan: false,
                unlinked: false,
                entries: None,
            });
        }
    }

    let scope = format!("refs/heads/{prefix}{}/", run_scope_key(results_dir));
    for repo in repos {
        let repo_path = Path::new(repo);
        if !repo_path.exists() {
            continue;
        }
        let listed = git(&["for-each-ref", "--format=%(refname:short)", &scope], repo_path);
        if listed.status != Some(0) {
            continue;
        }
        let held: HashSet<String> = worktree_list(repo_path, &mut list_memo)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|t| t.branch)
            .collect();
        for branch in listed.stdout_lines() {
            if held.contains(branch) || seen_lanes.contains(&lane_key(repo, branch)) {
                continue;
            }
            seen_lanes.insert(lane_key(repo, branch));
            out.push(DiscoveredLane {
                path: None,
                branch: Some(branch.to_string()),
                repo: Some(repo.clone()),
                missing: false,
                head: None,
                orphan: false,
                unlinked: false,
                entries: None,
            });
        }
    }

    out
}
