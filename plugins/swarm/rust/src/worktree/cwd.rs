use std::fs;
use std::path::{Path, PathBuf};

use crate::paths::clean_absolute;
use crate::roots::compare_key;

/// The part of `dir` below `top`, or `None` when `dir` is not inside it.
fn below(dir: &Path, top: &Path) -> Option<PathBuf> {
    let dir = clean_absolute(dir);
    let top_key = compare_key(top);
    let depth = dir.ancestors().position(|a| compare_key(a) == top_key)?;
    let parts: Vec<_> = dir.components().collect();
    Some(parts[parts.len() - depth..].iter().collect())
}

/// Where a leaf declared at `original_cwd` works inside its own `tree`: the same depth as in
/// the live checkout, so paths relative to its `cwd` still resolve.
///
/// The folder is created because a gitignored one is absent from a fresh tree, and a leaf
/// cannot start in a folder that does not exist.
pub fn tree_cwd(tree: &Path, toplevel: Option<&str>, original_cwd: &str) -> Result<PathBuf, String> {
    let Some(top) = toplevel.filter(|t| !t.is_empty()).map(Path::new) else {
        return Ok(tree.to_path_buf());
    };
    let original = Path::new(original_cwd);
    // Git reports the toplevel with links and short names resolved; the declared cwd may not be.
    let resolved = || below(&fs::canonicalize(original).ok()?, &fs::canonicalize(top).ok()?);
    let rel = below(original, top).or_else(resolved).ok_or_else(|| {
        format!(
            "cwd {original_cwd} is outside its repo {} -- a task with a worktree must sit inside the repo it was cut from",
            top.display()
        )
    })?;
    let dir = if rel.as_os_str().is_empty() { tree.to_path_buf() } else { tree.join(rel) };
    fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;

    #[test]
    fn a_cwd_keeps_its_depth_and_one_outside_the_repo_is_refused() {
        let dir = swarm_temp_dir("tree-cwd").unwrap();
        let (repo, tree) = (dir.join("repo"), dir.join("tree"));
        fs::create_dir_all(repo.join("Sub/deep")).unwrap();
        fs::create_dir_all(&tree).unwrap();
        let top = repo.to_string_lossy().replace('\\', "/");
        let at = |cwd: &Path| tree_cwd(&tree, Some(&top), &cwd.to_string_lossy());

        assert_eq!(at(&repo).unwrap(), tree);
        assert_eq!(at(&repo.join("Sub").join("deep")).unwrap(), tree.join("Sub").join("deep"));
        assert!(tree.join("Sub/deep").is_dir(), "the leaf's folder must exist before it starts");
        assert!(at(&dir.join("repo-other")).unwrap_err().contains("outside its repo"));
        assert_eq!(tree_cwd(&tree, None, "anything").unwrap(), tree);
        let _ = fs::remove_dir_all(&dir);
    }
}
