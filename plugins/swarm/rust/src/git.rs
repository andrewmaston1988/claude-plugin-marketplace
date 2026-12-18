use std::path::Path;
use std::time::Duration;

use crate::process::{self, ShellOutput};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepoLookup {
    Repo(String),
    None(&'static str),
    Failed(String),
}

pub fn git(args: &[&str], cwd: &Path) -> ShellOutput {
    process::run("git", args, Some(cwd), Some(Duration::from_secs(60)))
}

pub fn git_input(args: &[&str], cwd: &Path, input: &str) -> ShellOutput {
    process::run_with_input("git", args, Some(cwd), Some(input), Some(Duration::from_secs(60)))
}

pub fn rev_parse_commit(repo: &Path, spec: &str) -> Option<String> {
    let full = format!("{spec}^{{commit}}");
    let r = git(&["rev-parse", "--verify", &full], repo);
    let sha = r.stdout.trim();
    (r.status == Some(0) && !sha.is_empty()).then(|| sha.to_string())
}

pub fn is_ancestor(repo: &Path, ancestor: &str, descendant: &str) -> Option<bool> {
    let r = git(&["merge-base", "--is-ancestor", ancestor, descendant], repo);
    match r.status {
        Some(0) => Some(true),
        Some(1) => Some(false),
        _ => None,
    }
}

pub fn symbolic_head(repo: &Path) -> Option<String> {
    let r = git(&["symbolic-ref", "-q", "HEAD"], repo);
    let head = r.stdout.trim();
    (r.status == Some(0) && !head.is_empty()).then(|| head.to_string())
}

/// Port of `repoLookup` from `src/manifest-leaf-guard.mjs:15-35`.
pub fn repo_lookup(cwd: &Path) -> RepoLookup {
    if !cwd.exists() {
        return RepoLookup::None("missing-cwd");
    }
    let result = git(&["worktree", "list", "--porcelain"], cwd);
    let stderr = result.stderr.trim();
    if let Some(err) = result.error {
        return RepoLookup::Failed(err);
    }
    let Some(status) = result.status else {
        return RepoLookup::Failed("git returned no exit status".to_string());
    };
    if status != 0 {
        if status == 128 && stderr.to_ascii_lowercase().contains("not a git repository") {
            return RepoLookup::None("not-a-repo");
        }
        let suffix = if stderr.is_empty() {
            String::new()
        } else {
            format!(": {stderr}")
        };
        return RepoLookup::Failed(format!("git exited with status {status}{suffix}"));
    }
    if result.stdout.is_empty() {
        return RepoLookup::Failed("git returned empty worktree output".to_string());
    }
    let lines: Vec<&str> = result.stdout.trim().lines().collect();
    let end = lines.iter().position(|l| l.is_empty()).unwrap_or(lines.len());
    let main = &lines[..end];
    if main.contains(&"bare") {
        return RepoLookup::None("bare");
    }
    match main.first().and_then(|l| l.strip_prefix("worktree ")) {
        Some(path) => RepoLookup::Repo(path.trim().to_string()),
        None => RepoLookup::Failed("git returned no main worktree path".to_string()),
    }
}

pub fn real_repo_toplevel(cwd: &Path) -> Option<String> {
    match repo_lookup(cwd) {
        RepoLookup::Repo(r) => Some(r),
        _ => None,
    }
}

pub fn checkout_toplevel(cwd: &Path) -> Option<String> {
    let r = git(&["rev-parse", "--show-toplevel"], cwd);
    let s = r.stdout.trim();
    (r.status == Some(0) && !s.is_empty()).then(|| s.to_string())
}
