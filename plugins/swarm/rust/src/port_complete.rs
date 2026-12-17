use std::path::Path;

use crate::git::git;

const MARKERS: [&str; 6] = [
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "MERGE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
];

/// Port of `portInProgress` from `src/port-complete.mjs:11-25`.
/// Fail-closed: any git error or short answer reads as in progress.
pub fn port_in_progress(tree: &Path) -> bool {
    let mut args = vec!["rev-parse"];
    for name in MARKERS {
        args.push("--git-path");
        args.push(name);
    }
    let markers = git(&args, tree);
    if markers.status != Some(0) || markers.stdout.trim().is_empty() {
        return true;
    }
    let paths: Vec<&str> = markers.stdout_lines().collect();
    if paths.len() != MARKERS.len() {
        return true;
    }
    if paths.iter().any(|p| tree.join(p).exists()) {
        return true;
    }
    let unmerged = git(&["diff", "--name-only", "--diff-filter=U"], tree);
    unmerged.status != Some(0) || !unmerged.stdout.trim().is_empty()
}
