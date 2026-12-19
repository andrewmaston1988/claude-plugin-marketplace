use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct TreeRecord {
    pub name: Option<String>,
    pub path: String,
    pub branch: Option<String>,
    pub repo: Option<String>,
}

/// Configured tree root (`cfg.treeRoot`) or `<home>/.worktrees` (post-#549 default).
pub fn tree_root_for(cfg: Option<&Value>, home: &Path) -> PathBuf {
    if let Some(tr) = cfg
        .and_then(|c| c.get("treeRoot"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return PathBuf::from(tr);
    }
    home.join(".worktrees")
}

/// All existing tree roots (`tree_root_for` + legacy `<home>/worktrees` + `SWARM_LEGACY_TREE_ROOTS`).
pub fn tree_roots_for(cfg: Option<&Value>, home: &Path, extra_env: Option<&str>) -> Vec<PathBuf> {
    let mut candidates = vec![tree_root_for(cfg, home), home.join("worktrees")];
    if let Some(raw) = extra_env.filter(|s| !s.is_empty()) {
        if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) {
            for item in arr {
                if let Some(s) = item.as_str().filter(|s| !s.is_empty()) {
                    candidates.push(PathBuf::from(s));
                }
            }
        }
    }
    let mut out = Vec::new();
    for p in candidates {
        if p.exists() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Last two components `<project>/<run>` of a resultsDir.
pub fn run_tail(results_dir: &Path) -> Option<(String, String)> {
    let run = results_dir.file_name()?.to_str()?.to_string();
    let project = results_dir.parent()?.file_name()?.to_str()?.to_string();
    Some((project, run))
}

pub fn tree_dir_for(results_dir: &Path, name: &str, tree_root: &Path) -> PathBuf {
    if let Some((project, run)) = run_tail(results_dir) {
        tree_root.join(project).join(run).join(name)
    } else {
        results_dir.join(format!("wt-{name}"))
    }
}

pub fn tree_record_path(results_dir: &Path, name: &str) -> PathBuf {
    results_dir.join("trees").join(format!("{name}.json"))
}

pub fn read_tree_record(file: &Path) -> Option<TreeRecord> {
    let val = crate::fsx::read_json(file)?;
    let obj = val.as_object()?;
    let path = obj.get("path")?.as_str()?.to_string();
    if path.is_empty() {
        return None;
    }
    Some(TreeRecord {
        name: obj.get("name").and_then(Value::as_str).map(str::to_string),
        path,
        branch: obj
            .get("branch")
            .and_then(Value::as_str)
            .map(str::to_string),
        repo: obj.get("repo").and_then(Value::as_str).map(str::to_string),
    })
}

pub fn write_tree_record(
    results_dir: &Path,
    name: &str,
    path: &Path,
    branch: &str,
    repo: &Path,
) -> Result<(), String> {
    let dir = results_dir.join("trees");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir trees dir: {e}"))?;
    let canon_path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let canon_repo = fs::canonicalize(repo).unwrap_or_else(|_| repo.to_path_buf());
    let strip = |p: &Path| {
        let s = p.to_string_lossy();
        s.strip_prefix(r"\\?\").unwrap_or(&s).replace('\\', "/")
    };
    let rec = serde_json::json!({
        "name": name,
        "path": strip(&canon_path),
        "branch": branch,
        "repo": strip(&canon_repo),
    });
    let file = dir.join(format!("{name}.json"));
    crate::fsx::write_text_atomic(&file, &crate::json::to_pretty_js(&rec))
        .map_err(|e| format!("write tree record {}: {e}", file.display()))
}

pub fn list_tree_records(results_dir: &Path) -> Vec<TreeRecord> {
    let Ok(entries) = fs::read_dir(results_dir.join("trees")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.ends_with(".json") || name_str.contains(".tmp") {
            continue;
        }
        if let Some(rec) = read_tree_record(&entry.path()) {
            out.push(rec);
        }
    }
    out
}

pub fn legacy_tree_dirs(results_dir: &Path) -> Vec<TreeRecord> {
    let Ok(entries) = fs::read_dir(results_dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if let Some(stripped) = name_str.strip_prefix("wt-") {
            if entry.path().is_dir() {
                out.push(TreeRecord {
                    name: Some(stripped.to_string()),
                    path: entry.path().to_string_lossy().into_owned(),
                    branch: None,
                    repo: None,
                });
            }
        }
    }
    out
}
