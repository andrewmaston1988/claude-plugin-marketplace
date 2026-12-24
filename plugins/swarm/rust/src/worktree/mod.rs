pub mod add;
pub mod cwd;

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::worktree_branch_prefix;
use crate::git::git;
use crate::roots::compare_key;
use crate::worktree::add::{WORKTREE_ADD_TIMEOUT_MS, add_worktree};

#[derive(Debug, Clone)]
pub struct PreparedTree {
    pub path: PathBuf,
    pub branch: String,
    pub base_sha: String,
    pub reused: bool,
}

#[derive(Debug, Clone)]
pub struct CollectOutcome {
    pub path: PathBuf,
    pub branch: String,
    pub commits: usize,
    pub dirty: bool,
    pub kept: bool,
    pub head_sha: Option<String>,
}

#[derive(Debug, Clone)]
pub struct IntegrateConflict {
    pub branch: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct IntegrateOutcome {
    pub path: PathBuf,
    pub branch: String,
    pub merged: Vec<String>,
    pub conflicts: Vec<String>,
    pub conflict: Option<IntegrateConflict>,
    pub pending: Vec<String>,
}

/// Port of `sanitiseRef` (`src/worktree.mjs:35-41`).
pub fn sanitise_ref(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let chars: Vec<char> = name.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\') || ch.is_whitespace() {
            out.push('-');
            i += 1;
        } else if ch == '.' && chars.get(i + 1) == Some(&'.') {
            out.push('-');
            while chars.get(i) == Some(&'.') {
                i += 1;
            }
        } else if ch == '@' && chars.get(i + 1) == Some(&'{') {
            out.push('-');
            i += 2;
        } else {
            out.push(ch);
            i += 1;
        }
    }
    if let Some(stripped) = out.strip_suffix(".lock") {
        format!("{stripped}-")
    } else if let Some(stripped) = out.strip_suffix('.') {
        format!("{stripped}-")
    } else {
        out
    }
}

/// Port of `branchNameFor` (`src/worktree.mjs:48-52`).
pub fn branch_name_for(task: &Value, cfg: &Value) -> String {
    if let Some(explicit) = task
        .get("branchName")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return explicit.to_string();
    }
    let raw = task
        .get("worktreeName")
        .or_else(|| task.get("id"))
        .and_then(Value::as_str)
        .unwrap_or("leaf");
    let name = sanitise_ref(raw);
    let prefix = worktree_branch_prefix(Some(cfg));
    match task
        .get("branchScope")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        Some(scope) => format!("{prefix}{scope}/{name}"),
        None => format!("{prefix}{name}"),
    }
}

pub fn repo_head(repo: &Path) -> Option<String> {
    let r = git(&["rev-parse", "HEAD"], repo);
    let s = r.stdout.trim();
    (r.status == Some(0) && !s.is_empty()).then(|| s.to_string())
}

pub fn branch_exists(repo: &Path, branch: &str) -> bool {
    let ref_name = format!("refs/heads/{branch}");
    git(&["show-ref", "--verify", "--quiet", &ref_name], repo).status == Some(0)
}

fn canon_key(p: &Path) -> String {
    let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = resolved.to_string_lossy();
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
    compare_key(Path::new(stripped))
}

pub fn is_registered_worktree(tree: &Path, repo: &Path) -> bool {
    let r = git(&["worktree", "list", "--porcelain"], repo);
    if r.status != Some(0) {
        return false;
    }
    let target = canon_key(tree);
    r.stdout.lines().any(|line| {
        line.strip_prefix("worktree ")
            .is_some_and(|p| canon_key(Path::new(p.trim())) == target)
    })
}

/// Create, reuse, or reset a task's worktree from `base_sha` (`src/worktree.mjs:prepareIsolation`).
pub fn prepare_isolation(
    repo: &Path,
    tree_path: &Path,
    branch: &str,
    base_sha: &str,
    reset: bool,
) -> Result<PreparedTree, String> {
    if is_registered_worktree(tree_path, repo) && tree_path.exists() {
        if reset {
            let r = git(&["reset", "--hard", base_sha], tree_path);
            if r.status != Some(0) {
                return Err(format!("git reset --hard failed: {}", r.stderr.trim()));
            }
            let _ = git(&["clean", "-fd"], tree_path);
        }
        return Ok(PreparedTree {
            path: tree_path.to_path_buf(),
            branch: branch.to_string(),
            base_sha: base_sha.to_string(),
            reused: true,
        });
    }
    let exists = branch_exists(repo, branch);
    if exists && reset {
        let _ = git(&["branch", "-D", branch], repo);
        add_worktree(repo, tree_path, branch, base_sha, false, WORKTREE_ADD_TIMEOUT_MS)?;
    } else {
        add_worktree(repo, tree_path, branch, base_sha, exists, WORKTREE_ADD_TIMEOUT_MS)?;
    }
    Ok(PreparedTree {
        path: tree_path.to_path_buf(),
        branch: branch.to_string(),
        base_sha: base_sha.to_string(),
        reused: false,
    })
}

pub fn count_commits_ahead(tree: &Path, base_sha: &str) -> Result<usize, String> {
    let range = format!("{base_sha}..HEAD");
    let r = git(&["rev-list", "--count", &range], tree);
    if r.status != Some(0) {
        return Err(format!(
            "git rev-list --count {range} failed in {}: {}",
            tree.display(),
            r.stderr.trim()
        ));
    }
    r.stdout
        .trim()
        .parse::<usize>()
        .map_err(|e| format!("invalid commit count '{}': {e}", r.stdout.trim()))
}

pub fn measure_uncommitted(tree: &Path) -> Result<usize, String> {
    let s = tree.to_string_lossy();
    let r = if s.starts_with("/mnt/") {
        git(&["-c", "core.filemode=false", "status", "--porcelain", "--untracked-files=all"], tree)
    } else {
        git(&["status", "--porcelain", "--untracked-files=all"], tree)
    };
    if r.status != Some(0) {
        return Err(format!(
            "git status --porcelain failed in {}: {}",
            tree.display(),
            r.stderr.trim()
        ));
    }
    Ok(r.stdout.lines().filter(|l| !l.trim().is_empty()).count())
}

pub fn is_dirty(tree: &Path) -> Result<bool, String> {
    Ok(measure_uncommitted(tree)? > 0)
}

/// Inspect a leaf's worktree after completion; remove ONLY when probes succeed and prove
/// the tree is clean with zero commits (unless `keep_always`). Probe failures preserve the tree.
pub fn collect(
    repo: &Path,
    tree_path: &Path,
    branch: &str,
    base_sha: &str,
    keep_always: bool,
) -> Result<CollectOutcome, String> {
    let commits = count_commits_ahead(tree_path, base_sha)?;
    let dirty = is_dirty(tree_path)?;
    let head_sha = repo_head(tree_path);
    let keep = keep_always || commits > 0 || dirty;
    if !keep {
        let tree_str = tree_path.to_string_lossy().into_owned();
        let _ = git(&["worktree", "remove", "--force", &tree_str], repo);
        let _ = fs::remove_dir_all(tree_path);
        let _ = git(&["worktree", "prune"], repo);
        let _ = git(&["branch", "-D", branch], repo);
    }
    Ok(CollectOutcome {
        path: tree_path.to_path_buf(),
        branch: branch.to_string(),
        commits,
        dirty,
        kept: keep,
        head_sha,
    })
}

/// Merge `source_branches` sequentially into the target worktree (`src/worktree.mjs:integrate`).
pub fn integrate(
    repo: &Path,
    into_tree: &Path,
    into_branch: &str,
    base_sha: &str,
    source_branches: &[String],
    reset: bool,
) -> Result<IntegrateOutcome, String> {
    prepare_isolation(repo, into_tree, into_branch, base_sha, false)?;
    // Refuse to start if an earlier merge left MERGE_HEAD unresolved. Probe before any reset:
    // erasing the conflict state here would let the merge proceed as if nothing went wrong.
    let mh = git(&["rev-parse", "--verify", "-q", "MERGE_HEAD"], into_tree);
    if mh.status == Some(0) {
        return Err(format!(
            "integrate target {} already has an unfinished merge (MERGE_HEAD present)",
            into_tree.display()
        ));
    }
    if reset {
        let r = git(&["reset", "--hard", base_sha], into_tree);
        if r.status != Some(0) {
            return Err(format!("git reset --hard failed: {}", r.stderr.trim()));
        }
        let _ = git(&["clean", "-fd"], into_tree);
    }
    let mut merged = Vec::new();
    let mut conflicts = Vec::new();
    let mut conflict = None;
    let mut pending = Vec::new();
    for (idx, src) in source_branches.iter().enumerate() {
        let r = git(&["merge", "--no-ff", "--no-edit", src], into_tree);
        if r.status == Some(0) {
            merged.push(src.clone());
        } else {
            // Stop at the first conflict and leave conflict markers in place for resolution.
            let unmerged = git(&["diff", "--name-only", "--diff-filter=U"], into_tree);
            let mut paths: Vec<String> = unmerged
                .stdout
                .lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect();
            if paths.is_empty() {
                paths.push(r.stderr.trim().to_string());
            }
            conflicts.extend(paths.iter().cloned());
            pending.extend(source_branches[idx + 1..].iter().cloned());
            conflict = Some(IntegrateConflict {
                branch: src.clone(),
                paths,
            });
            break;
        }
    }
    Ok(IntegrateOutcome {
        path: into_tree.to_path_buf(),
        branch: into_branch.to_string(),
        merged,
        conflicts,
        conflict,
        pending,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::git;
    use crate::temp_dir::swarm_temp_dir;
    use std::fs;
    use std::path::Path;

    fn init_repo(dir: &Path) -> String {
        assert_eq!(git(&["init", "-b", "main"], dir).status, Some(0));
        assert_eq!(git(&["config", "user.email", "t@t.local"], dir).status, Some(0));
        assert_eq!(git(&["config", "user.name", "T"], dir).status, Some(0));
        fs::write(dir.join("file.txt"), "base\n").unwrap();
        assert_eq!(git(&["add", "."], dir).status, Some(0));
        assert_eq!(git(&["commit", "-m", "init"], dir).status, Some(0));
        git(&["rev-parse", "HEAD"], dir).stdout.trim().to_string()
    }

    #[test]
    fn integrate_stops_on_first_conflict_leaves_markers_and_refuses_unfinished_merge() {
        let tmp = swarm_temp_dir("wt-int-").unwrap();
        let repo = tmp.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let base = init_repo(&repo);

        let wt_a = tmp.join("wt-a");
        prepare_isolation(&repo, &wt_a, "swarm/a", &base, false).unwrap();
        fs::write(wt_a.join("file.txt"), "from A\n").unwrap();
        assert_eq!(git(&["add", "file.txt"], &wt_a).status, Some(0));
        assert_eq!(git(&["commit", "-m", "A"], &wt_a).status, Some(0));

        let wt_b = tmp.join("wt-b");
        prepare_isolation(&repo, &wt_b, "swarm/b", &base, false).unwrap();
        fs::write(wt_b.join("file.txt"), "from B\n").unwrap();
        assert_eq!(git(&["add", "file.txt"], &wt_b).status, Some(0));
        assert_eq!(git(&["commit", "-m", "B"], &wt_b).status, Some(0));

        let wt_c = tmp.join("wt-c");
        prepare_isolation(&repo, &wt_c, "swarm/c", &base, false).unwrap();
        fs::write(wt_c.join("c.txt"), "from C\n").unwrap();
        assert_eq!(git(&["add", "c.txt"], &wt_c).status, Some(0));
        assert_eq!(git(&["commit", "-m", "C"], &wt_c).status, Some(0));

        let into = tmp.join("into");
        let out = integrate(
            &repo,
            &into,
            "swarm/into",
            &base,
            &["swarm/a".into(), "swarm/b".into(), "swarm/c".into()],
            false,
        )
        .unwrap();
        assert_eq!(out.merged, vec!["swarm/a"]);
        assert_eq!(out.conflicts, vec!["file.txt"]);
        let conflict = out.conflict.expect("the conflicted branch");
        assert_eq!(conflict.branch, "swarm/b");
        assert_eq!(conflict.paths, vec!["file.txt"]);
        assert_eq!(out.pending, vec!["swarm/c"]);
        assert!(fs::read_to_string(into.join("file.txt")).unwrap().contains("<<<<<<<"));
        assert!(!into.join("c.txt").exists());

        let err = integrate(&repo, &into, "swarm/into", &base, &["swarm/c".into()], false).unwrap_err();
        assert!(err.contains("MERGE_HEAD"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sanitise_ref_strips_invalid_git_ref_characters() {
        assert_eq!(sanitise_ref("node~child"), "node-child");
        assert_eq!(sanitise_ref("a..b"), "a-b");
        assert_eq!(sanitise_ref("ref.lock"), "ref-");
        assert_eq!(sanitise_ref("foo@{0}"), "foo-0}");
    }

    #[test]
    fn prepare_isolation_cuts_from_pinned_base_after_live_head_moves() {
        let tmp = swarm_temp_dir("wt-base-").unwrap();
        let repo = tmp.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let base = init_repo(&repo);

        // Advance live HEAD past pinned base
        fs::write(repo.join("later.txt"), "later\n").unwrap();
        assert_eq!(git(&["add", "later.txt"], &repo).status, Some(0));
        assert_eq!(git(&["commit", "-m", "later"], &repo).status, Some(0));

        let wt = tmp.join("wt");
        prepare_isolation(&repo, &wt, "swarm/from-base", &base, false).unwrap();
        assert!(!wt.join("later.txt").exists(), "worktree must be cut from pinned base, not moved HEAD");
        assert_eq!(repo_head(&wt).as_deref(), Some(base.as_str()));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn measure_uncommitted_counts_nested_untracked_and_modified_files() {
        let tmp = swarm_temp_dir("wt-uncom-").unwrap();
        let repo = tmp.join("repo");
        fs::create_dir_all(&repo).unwrap();
        let base = init_repo(&repo);
        let wt = tmp.join("wt");
        prepare_isolation(&repo, &wt, "swarm/uncom", &base, false).unwrap();

        assert_eq!(measure_uncommitted(&wt).unwrap(), 0);
        fs::write(wt.join("file.txt"), "edited\n").unwrap();
        fs::create_dir_all(wt.join("nested/dir")).unwrap();
        fs::write(wt.join("nested/dir/new.txt"), "u\n").unwrap();
        assert_eq!(measure_uncommitted(&wt).unwrap(), 2);

        let _ = fs::remove_dir_all(&tmp);
    }
}
