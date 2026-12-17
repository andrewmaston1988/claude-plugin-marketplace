use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::paths;
use crate::roots::normalize_for_compare;
use crate::tree_records::{
    TreeRecord, legacy_tree_dirs, list_tree_records, run_tail, tree_roots_for,
};

pub fn run_scratch_dir(results_dir: &Path, tree_root: &Path) -> Option<PathBuf> {
    let (project, run) = run_tail(results_dir)?;
    Some(tree_root.join(project).join(run))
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
        let abs = paths::clean(std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf()));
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
