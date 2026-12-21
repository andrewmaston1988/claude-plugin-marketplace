use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::git::RepoLookup;
use crate::providers::allowed_roots_for;
use crate::roots::is_under_root;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CwdAllowed {
    Allowed,
    OutsideRoots,
    LookupFailed(String),
}

pub struct GovernanceIo<'a> {
    pub home: PathBuf,
    pub tree_roots: Vec<PathBuf>,
    pub repo_lookup: &'a (dyn Fn(&Path) -> RepoLookup + Sync),
    pub retry_delay_ms: u64,
}

fn unconfigured(provider: &str, root_label: &str) -> String {
    format!(
        "provider '{provider}' has no {root_label} configured, and swarm runs nothing outside its configured roots — so every task is refused. Run /swarm:swarm setup to choose the directory roots swarm may work in, or add {root_label} to ~/.swarm/config.json by hand."
    )
}

/// Map a WSL snapshot directory (or subdirectory inside it) back to its requester's
/// Windows logical repo path using `SWARM_LOGICAL_REPO` + `SWARM_SNAPSHOT_DIR`.
/// Single source of truth called by `manifest/loader.rs`, `manifest/normalize.rs`, and `dispatch.rs`.
pub fn logical_cwd_for_governance(cwd: &str, env: &HashMap<String, String>) -> String {
    match (
        env.get("SWARM_LOGICAL_REPO").filter(|s| !s.trim().is_empty()),
        env.get("SWARM_SNAPSHOT_DIR").filter(|s| !s.trim().is_empty()),
    ) {
        (Some(logical), Some(snap)) if is_under_root(cwd, snap) => {
            let snap_norm = snap.replace('\\', "/");
            let snap_trimmed = snap_norm.trim_end_matches('/');
            let orig_norm = cwd.replace('\\', "/");
            let suffix = orig_norm
                .strip_prefix(snap_trimmed)
                .unwrap_or("")
                .trim_start_matches('/');
            if suffix.is_empty() {
                logical.clone()
            } else {
                format!("{}/{suffix}", logical.trim_end_matches(['/', '\\']))
            }
        }
        _ => cwd.to_string(),
    }
}

/// Port of `cwdAllowed` (`src/governance.mjs:34-44`).
pub fn cwd_allowed(cwd: &str, roots: &[String], io: &GovernanceIo<'_>) -> CwdAllowed {
    let in_roots = |p: &str| roots.iter().any(|r| is_under_root(p, r));
    if in_roots(cwd) {
        return CwdAllowed::Allowed;
    }
    let home_str = io.home.to_string_lossy();
    let mine = is_under_root(cwd, &home_str)
        || io
            .tree_roots
            .iter()
            .any(|r| is_under_root(cwd, &r.to_string_lossy()));
    if !mine {
        return CwdAllowed::OutsideRoots;
    }
    match (io.repo_lookup)(Path::new(cwd)) {
        RepoLookup::Failed(err) => CwdAllowed::LookupFailed(err),
        RepoLookup::Repo(repo) => {
            if in_roots(&repo) {
                return CwdAllowed::Allowed;
            }
            if let Some(logical) = crate::wsl::repos::clone_identity(Path::new(&repo))
                && in_roots(&logical)
            {
                return CwdAllowed::Allowed;
            }
            CwdAllowed::OutsideRoots
        }
        _ => CwdAllowed::OutsideRoots,
    }
}

/// Port of `checkGovernance` (`src/governance.mjs:67-92`).
pub fn check_governance(
    provider: &str,
    model: &str,
    eff_cwd: &str,
    label: &str,
    cfg: &Value,
    errors: &mut Vec<String>,
    io: &GovernanceIo<'_>,
) {
    let allowed = allowed_roots_for(cfg, provider);
    let Some(roots) = allowed.roots else {
        errors.push(format!(
            "{label}: {}",
            unconfigured(provider, &allowed.denied_by)
        ));
        return;
    };
    let mut result = cwd_allowed(eff_cwd, &roots, io);
    if matches!(result, CwdAllowed::LookupFailed(_)) {
        if io.retry_delay_ms > 0 {
            thread::sleep(Duration::from_millis(io.retry_delay_ms));
        }
        result = cwd_allowed(eff_cwd, &roots, io);
    }
    match result {
        CwdAllowed::Allowed => {}
        CwdAllowed::LookupFailed(err) => {
            errors.push(format!(
                "{label}: git repo lookup failed for provider '{provider}' model '{model}' at cwd '{eff_cwd}' — {err}"
            ));
        }
        CwdAllowed::OutsideRoots => {
            let reason = if provider == "claude" {
                "swarm runs nothing outside its configured roots"
            } else {
                "blocked by data governance policy (only Anthropic is covered by the data agreement)"
            };
            errors.push(format!(
                "{label}: provider '{provider}' model '{model}' and its cwd '{eff_cwd}' is not under any {} entry — {reason}. Configure {} in ~/.swarm/config.json to permit this provider there.",
                allowed.denied_by, allowed.denied_by
            ));
        }
    }
}

/// Port of `checkRunRoots` (`src/governance.mjs:94-109`).
/// Returns `Err(())` when the run's repo is outside every seated provider's roots (after pushing the error).
pub fn check_run_roots(
    gate_ids: &[String],
    cfg: &Value,
    toplevel: &str,
    errors: &mut Vec<String>,
) -> Result<(), ()> {
    let mut gate_roots = Vec::new();
    let mut seen_roots = HashSet::new();
    let mut labels = Vec::new();
    let mut seen_labels = HashSet::new();

    for id in gate_ids {
        let res = allowed_roots_for(cfg, id);
        if seen_labels.insert(res.denied_by.clone()) {
            labels.push(res.denied_by);
        }
        if let Some(roots) = res.roots {
            for r in roots {
                if seen_roots.insert(r.clone()) {
                    gate_roots.push(r);
                }
            }
        }
    }
    if !gate_roots.is_empty() && !gate_roots.iter().any(|r| is_under_root(toplevel, r)) {
        errors.push(format!(
            "swarm: this run's repo '{toplevel}' is not under any allowedRoots entry for the providers it seats ({}) — dispatch from a repo under {}, or add its root to {} in ~/.swarm/config.json",
            gate_ids.join(", "),
            gate_roots.join(", "),
            labels.join(" / ")
        ));
        return Err(());
    }
    Ok(())
}
