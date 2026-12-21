use std::fs;
use std::path::{Path, PathBuf};

use crate::git::git;
use crate::roots::normalize_for_compare;
use crate::temp_dir::swarm_temp_dir_in;
use crate::wsl::paths::is_windows_path;

pub const SNAPSHOT_REF_PREFIX: &str = "refs/swarm/snapshot/";

#[derive(Debug, Clone)]
pub enum CloneError {
    Foreign(String),
    Git(String),
}

impl std::fmt::Display for CloneError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Foreign(m) | Self::Git(m) => f.write_str(m),
        }
    }
}

fn repo_key(path: &str) -> String {
    let slashed = path.replace('\\', "/");
    if is_windows_path(&slashed) || slashed.starts_with("//") {
        slashed.to_ascii_lowercase()
    } else {
        slashed
    }
}

fn git_or_err(cwd: &Path, args: &[&str]) -> Result<String, CloneError> {
    let r = git(args, cwd);
    if r.error.is_some() || r.status != Some(0) {
        let detail = r
            .error
            .unwrap_or_else(|| r.stderr.trim().to_string());
        return Err(CloneError::Git(format!(
            "git {} failed in {}: {detail}",
            args.join(" "),
            cwd.display()
        )));
    }
    Ok(r.stdout.trim().to_string())
}

pub fn clone_path(clone_root: &Path, name: &str) -> Result<PathBuf, CloneError> {
    let bad_char = |c: char| {
        matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20
    };
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.chars().any(bad_char)
        || name.ends_with('.')
        || name.ends_with(' ')
    {
        return Err(CloneError::Foreign("invalid Git clone name".to_string()));
    }
    Ok(clone_root.join(name))
}

pub fn clone_identity(physical: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(physical).ok()?;
    if !meta.is_dir() {
        return None;
    }
    let dot_git = fs::symlink_metadata(physical.join(".git")).ok()?;
    if !dot_git.is_dir() {
        return None;
    }
    let r = git(&["config", "--local", "--get", "swarm.logicalRepo"], physical);
    (r.status == Some(0)).then(|| r.stdout.trim().to_string())
}

pub fn ensure_clone(
    name: &str,
    logical: &str,
    clone_root: &Path,
    create: bool,
) -> Result<PathBuf, CloneError> {
    let physical = clone_path(clone_root, name)?;
    if logical.trim().is_empty() || logical.contains(['\r', '\n', '\0']) {
        return Err(CloneError::Foreign("invalid logical Git repo".to_string()));
    }
    if create && fs::symlink_metadata(&physical).is_err() {
        fs::create_dir_all(clone_root)
            .map_err(|e| CloneError::Git(format!("mkdir {}: {e}", clone_root.display())))?;
        let temp = swarm_temp_dir_in(clone_root, ".swarm-init-")
            .map_err(|e| CloneError::Git(format!("mkdtemp: {e}")))?;
        let init_res = (|| -> Result<(), CloneError> {
            git_or_err(&temp, &["init", "--quiet"])?;
            git_or_err(&temp, &["config", "--local", "core.filemode", "false"])?;
            git_or_err(&temp, &["config", "--local", "swarm.logicalRepo", logical])?;
            fs::rename(&temp, &physical)
                .map_err(|e| CloneError::Git(format!("rename clone: {e}")))?;
            Ok(())
        })();
        if init_res.is_err() {
            let _ = fs::remove_dir_all(&temp);
            init_res?;
        }
    }
    let identity = clone_identity(&physical);
    if identity
        .as_deref()
        .is_none_or(|id| repo_key(id) != repo_key(logical))
    {
        return Err(CloneError::Foreign(format!(
            "{} is not a registered clone of {logical}; check wsl.cloneRoot for a name collision",
            physical.display()
        )));
    }
    Ok(physical)
}

pub fn sync_clone(physical: &Path, head: &str, snapshot: &str) -> Result<String, CloneError> {
    if !snapshot.starts_with(SNAPSHOT_REF_PREFIX) {
        return Err(CloneError::Git("invalid snapshot ref".to_string()));
    }
    git_or_err(physical, &["check-ref-format", snapshot])?;
    let commit = git_or_err(physical, &["rev-parse", "--verify", &format!("{snapshot}^{{commit}}")])?;
    if commit != head {
        let parent = git_or_err(physical, &["rev-parse", "--verify", &format!("{commit}^")])?;
        if parent != head {
            return Err(CloneError::Git(format!(
                "pushed snapshot {snapshot} does not have {head} as its parent"
            )));
        }
    }
    Ok(commit)
}

pub fn build_snapshot(
    physical: &Path,
    head: &str,
    snapshot: &str,
    dir: &Path,
) -> Result<PathBuf, CloneError> {
    if fs::symlink_metadata(dir).is_ok() {
        return Err(CloneError::Git(format!(
            "snapshot directory {} already exists; choose a path that does not exist",
            dir.display()
        )));
    }
    let commit = sync_clone(physical, head, snapshot)?;
    if let Some(parent) = dir.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| CloneError::Git(format!("mkdir {}: {e}", parent.display())))?;
    }
    let out = std::process::Command::new("git")
        .args(["worktree", "add", "--detach"])
        .arg(dir)
        .arg(&commit)
        .current_dir(physical)
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .output()
        .map_err(|e| CloneError::Git(format!("spawn git worktree add: {e}")))?;
    if !out.status.success() {
        return Err(CloneError::Git(format!(
            "git worktree add failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(dir.to_path_buf())
}

pub fn remove_snapshot(physical: &Path, dir: &Path) -> Result<(), CloneError> {
    let out = git_or_err(physical, &["worktree", "list", "--porcelain"])?;
    let listed: Vec<String> = out
        .lines()
        .filter_map(|l| l.strip_prefix("worktree "))
        .map(str::to_string)
        .collect();
    let target = normalize_for_compare(&dir.to_string_lossy());
    if let Some(first) = listed.first()
        && normalize_for_compare(first) == target
    {
        return Err(CloneError::Git(format!(
            "refusing to remove {}: it is the main worktree of {}; left in place",
            dir.display(),
            physical.display()
        )));
    }
    if !listed
        .iter()
        .any(|t| normalize_for_compare(t) == target)
    {
        return Err(CloneError::Git(format!(
            "refusing to remove {}: it is not a worktree of {}; left in place",
            dir.display(),
            physical.display()
        )));
    }
    let dir_s = dir.to_string_lossy().into_owned();
    git_or_err(physical, &["worktree", "remove", "--force", &dir_s])?;
    Ok(())
}

fn ref_timestamp_ms(short: &str) -> Option<i64> {
    // Format: `run-<pid>-<epoch_ms>`
    let tail = short.strip_prefix("run-")?;
    let (_, ms_s) = tail.rsplit_once('-')?;
    ms_s.parse::<i64>().ok()
}

/// Remove stale snapshot directories under `<service_dir>/snapshots/` (both registered git
/// worktrees and orphaned directories left by earlier runs/crashes) and prune stale
/// `refs/swarm/snapshot/run-*` refs in `clone_root` clones.
/// Preserves any entry in `active_snapshots`, and skips snapshot dirs (by mtime) or
/// `run-<pid>-<ms>` refs (by embedded epoch ms) younger than `min_age` so a concurrent
/// client's freshly pushed snapshot cannot be deleted before its `/v1/exec` starts.
pub fn prune_stale_snapshots(
    service_dir: &Path,
    clone_root: Option<&Path>,
    active_snapshots: &std::collections::HashSet<String>,
    min_age: std::time::Duration,
) -> usize {
    let mut removed = 0usize;
    let now_ms = crate::markers::now_ms();
    let min_age_ms = min_age.as_millis() as i64;
    let clones: Vec<PathBuf> = clone_root
        .and_then(|root| fs::read_dir(root).ok())
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| clone_identity(p).is_some())
        .collect();

    let snap_root = service_dir.join("snapshots");
    if let Ok(entries) = fs::read_dir(&snap_root) {
        for ent in entries.flatten() {
            let name = ent.file_name().to_string_lossy().into_owned();
            if active_snapshots.contains(&name) {
                continue;
            }
            let path = ent.path();
            if min_age_ms > 0
                && let Some(mtime) = crate::fsx::mtime_ms(&path)
                && now_ms.saturating_sub(mtime) < min_age_ms
            {
                continue;
            }
            let mut removed_via_git = false;
            for clone in &clones {
                if remove_snapshot(clone, &path).is_ok() {
                    removed_via_git = true;
                    break;
                }
            }
            if !removed_via_git {
                let ok = if path.is_dir() {
                    fs::remove_dir_all(&path).is_ok()
                } else {
                    fs::remove_file(&path).is_ok()
                };
                if ok {
                    removed += 1;
                }
            } else {
                removed += 1;
            }
        }
    }

    for clone in &clones {
        let _ = git(&["worktree", "prune"], clone);
        let refs = git(
            &["for-each-ref", "--format=%(refname)", SNAPSHOT_REF_PREFIX],
            clone,
        );
        if refs.status == Some(0) {
            for refname in refs.stdout.lines().map(str::trim).filter(|s| !s.is_empty()) {
                let short = refname.strip_prefix(SNAPSHOT_REF_PREFIX).unwrap_or(refname);
                if active_snapshots.contains(short) {
                    continue;
                }
                if min_age_ms > 0
                    && let Some(ts_ms) = ref_timestamp_ms(short)
                    && now_ms.saturating_sub(ts_ms) < min_age_ms
                {
                    continue;
                }
                let _ = git(&["update-ref", "-d", refname], clone);
            }
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use std::fs;
    use std::process::Command;

    #[test]
    fn wsl_service_clone_sets_core_filemode_false() {
        let tmp = swarm_temp_dir("wsl-filemode-").unwrap();
        let clone_root = tmp.join("clones");
        fs::create_dir_all(&clone_root).unwrap();
        let physical = ensure_clone("aegis-noir-1234", "C:/code/aegis-noir", &clone_root, true).unwrap();

        let out = Command::new("git")
            .args(["config", "--local", "--get", "core.filemode"])
            .current_dir(&physical)
            .output()
            .unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "false");

        let _ = fs::remove_dir_all(&tmp);
    }
}
