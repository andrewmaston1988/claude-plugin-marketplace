use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::discover::run_scratch_dir;
use crate::fsx;
use crate::git::git;
use crate::paths;
use crate::roots::{compare_key, normalize_for_compare};
use crate::tree_records::{list_tree_records, tree_root_for, tree_roots_for};

#[derive(Debug, Clone)]
pub struct WorktreeEntry {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    Linked,
    Unlinked,
    Unknown,
}

pub fn worktree_list(
    repo: &Path,
    memo: &mut HashMap<String, Option<Vec<WorktreeEntry>>>,
) -> Option<Vec<WorktreeEntry>> {
    let key = normalize_for_compare(&repo.to_string_lossy());
    if let Some(cached) = memo.get(&key) {
        return cached.clone();
    }
    let r = git(&["worktree", "list", "--porcelain"], repo);
    let rows = if r.status == Some(0) {
        let mut out = Vec::new();
        let mut cur: Option<WorktreeEntry> = None;
        for line in r.stdout.lines() {
            if let Some(rest) = line.strip_prefix("worktree ") {
                if let Some(c) = cur.take() {
                    out.push(c);
                }
                let p = paths::clean_absolute(Path::new(rest.trim()));
                cur = Some(WorktreeEntry {
                    path: p.to_string_lossy().into_owned(),
                    branch: None,
                    head: None,
                });
            } else if let Some(ref mut c) = cur {
                if let Some(rest) = line.strip_prefix("branch ") {
                    let b = rest.trim().strip_prefix("refs/heads/").unwrap_or(rest.trim());
                    c.branch = Some(b.to_string());
                } else if let Some(rest) = line.strip_prefix("HEAD ") {
                    c.head = Some(rest.trim().to_string());
                }
            }
        }
        if let Some(c) = cur {
            out.push(c);
        }
        Some(out)
    } else {
        None
    };
    memo.insert(key, rows.clone());
    rows
}

fn run_of_tree(tree_path: &Path, tree_root: &Path, runs_root: &Path) -> PathBuf {
    let norm_tree = compare_key(tree_path);
    let norm_root = compare_key(tree_root);
    let prefix = format!("{norm_root}/");
    if let Some(rel) = norm_tree.strip_prefix(&prefix) {
        let parts: Vec<&str> = rel.split('/').filter(|s| !s.is_empty()).collect();
        if parts.len() >= 2 {
            return runs_root.join(parts[0]).join(parts[1]);
        }
    }
    tree_path.parent().unwrap_or(tree_path).to_path_buf()
}

pub fn registered_for_run(
    repo: &Path,
    results_dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
    memo: &mut HashMap<String, Option<Vec<WorktreeEntry>>>,
) -> Vec<WorktreeEntry> {
    let Some(rows) = worktree_list(repo, memo) else {
        return Vec::new();
    };
    let dir = paths::clean_absolute(results_dir);
    let runs_root = dir
        .parent()
        .and_then(Path::parent)
        .unwrap_or(&dir)
        .to_path_buf();
    let want = normalize_for_compare(&dir.to_string_lossy());
    let mut roots = vec![tree_root_for(cfg, home)];
    roots.extend(tree_roots_for(cfg, home, extra_legacy_env));
    rows.into_iter()
        .filter(|row| {
            roots.iter().any(|root| {
                let candidate = run_of_tree(Path::new(&row.path), root, &runs_root);
                normalize_for_compare(&candidate.to_string_lossy()) == want
            })
        })
        .collect()
}

pub fn repo_of_worktree(worktree_path: &Path) -> Option<String> {
    let r = git(&["rev-parse", "--git-common-dir"], worktree_path);
    if r.status != Some(0) || r.stdout.trim().is_empty() {
        return None;
    }
    let common = worktree_path.join(r.stdout.trim());
    let abs = paths::clean_absolute(&common);
    abs.parent().map(|p| p.to_string_lossy().into_owned())
}

pub fn repos_of_trees(
    dir: &Path,
    cfg: Option<&Value>,
    home: &Path,
    extra_legacy_env: Option<&str>,
) -> Vec<String> {
    let mut roots = vec![paths::clean_absolute(dir)];
    for root in tree_roots_for(cfg, home, extra_legacy_env) {
        if let Some(scratch) = run_scratch_dir(dir, &root) {
            roots.push(scratch);
        }
    }
    let mut seen_roots = HashSet::new();
    let mut out = Vec::new();
    for root in roots {
        if !seen_roots.insert(compare_key(&root)) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let p = entry.path();
            if p.is_dir() && p.join(".git").exists() {
                if let Some(repo) = repo_of_worktree(&p) {
                    out.push(repo);
                }
            }
        }
    }
    out
}

pub fn canonical_path(path: &Path) -> PathBuf {
    path.canonicalize()
        .map(paths::clean)
        .unwrap_or_else(|_| paths::clean_absolute(path))
}

pub fn worktree_link(path: &Path, memo: &mut HashMap<String, LinkState>) -> LinkState {
    let key = normalize_for_compare(&path.to_string_lossy());
    if let Some(&v) = memo.get(&key) {
        return v;
    }
    let top = git(&["rev-parse", "--show-toplevel"], path);
    let verdict = if top.status != Some(0) || top.stdout.trim().is_empty() {
        LinkState::Unknown
    } else {
        let a = normalize_for_compare(&canonical_path(Path::new(top.stdout.trim())).to_string_lossy());
        let b = normalize_for_compare(&canonical_path(path).to_string_lossy());
        if a == b {
            LinkState::Linked
        } else {
            LinkState::Unlinked
        }
    };
    memo.insert(key, verdict);
    verdict
}

pub fn is_worktree_root(path: &Path, memo: &mut HashMap<String, LinkState>) -> bool {
    worktree_link(path, memo) == LinkState::Linked
}

pub fn is_unlinked(path: &Path, memo: &mut HashMap<String, LinkState>) -> bool {
    worktree_link(path, memo) == LinkState::Unlinked
}

pub fn entry_count(path: &Path) -> Option<usize> {
    fs::read_dir(path).ok().map(|rd| rd.count())
}

pub fn repo_from_records(results_dir: &Path, name: Option<&str>) -> Option<String> {
    if let Some(n) = name {
        if let Some(rec) = list_tree_records(results_dir)
            .into_iter()
            .find(|r| r.name.as_deref() == Some(n))
        {
            if let Some(repo) = rec.repo {
                return Some(paths::clean_absolute(Path::new(&repo)).to_string_lossy().into_owned());
            }
        }
    }
    let bases = fsx::read_json(&results_dir.join("bases.json"))?;
    let repos: Vec<&str> = bases
        .as_object()?
        .keys()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .collect();
    if repos.len() == 1 {
        return Some(
            paths::clean_absolute(Path::new(repos[0]))
                .to_string_lossy()
                .into_owned(),
        );
    }
    None
}

pub fn tree_facts(path: &Path, memo: &mut HashMap<String, LinkState>) -> Option<(String, Option<String>)> {
    if !is_worktree_root(path, memo) {
        return None;
    }
    let repo = repo_of_worktree(path)?;
    let head = git(&["rev-parse", "--abbrev-ref", "HEAD"], path);
    let branch = (head.status == Some(0))
        .then(|| head.stdout.trim().to_string())
        .filter(|s| !s.is_empty() && s != "HEAD");
    Some((repo, branch))
}
