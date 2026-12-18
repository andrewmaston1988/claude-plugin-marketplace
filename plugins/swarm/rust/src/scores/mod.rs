pub mod aggregate;
pub mod prior;

use serde_json::Value;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use crate::results::anchor_path;

pub fn scores_path(home: &Path) -> PathBuf {
    home.join("model-scores.jsonl")
}

pub fn read_rows(path: &Path) -> Vec<Value> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut rows = Vec::new();
    for line in text.split('\n') {
        if line.trim().is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(line) {
            rows.push(val);
        }
    }
    rows
}

pub fn canonical_run_key(p: &str, home: &Path) -> Option<String> {
    let t = p.trim();
    if t.is_empty() || t == "." {
        return None;
    }
    anchor_path(t, home).map(|k| k.to_ascii_lowercase())
}

pub fn graded_run_keys(rows: &[Value], home: &Path) -> HashSet<String> {
    let mut keys = HashSet::new();
    for row in rows {
        if let Some(rd) = row.get("resultsDir").and_then(Value::as_str) {
            if let Some(k) = canonical_run_key(rd, home) {
                keys.insert(k);
            }
        }
    }
    keys
}

/// Stream `model-scores.jsonl` line-by-line into the set of graded run keys without
/// loading the entire file or materializing parsed rows in memory.
pub fn graded_run_keys_from_file(path: &Path, home: &Path) -> HashSet<String> {
    let Ok(file) = File::open(path) else {
        return HashSet::new();
    };
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut keys = HashSet::new();
    while reader.read_line(&mut line).unwrap_or(0) > 0 {
        if !line.trim().is_empty() {
            if let Ok(val) = serde_json::from_str::<Value>(&line) {
                if let Some(rd) = val.get("resultsDir").and_then(Value::as_str) {
                    if let Some(k) = canonical_run_key(rd, home) {
                        keys.insert(k);
                    }
                }
            }
        }
        line.clear();
    }
    keys
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_run_key_anchors_output_and_runs_and_lowercases() {
        let home = Path::new("/home/u/.swarm");
        assert_eq!(
            canonical_run_key("/home/u/.swarm/output/ProjA/Run1", home).as_deref(),
            Some("proja/run1")
        );
        assert_eq!(
            canonical_run_key("C:\\Users\\A\\.swarm\\runs\\ProjA\\Run1\\", home).as_deref(),
            Some("proja/run1")
        );
        assert_eq!(canonical_run_key("  ", home), None);
        assert_eq!(canonical_run_key(".", home), None);
    }

    #[test]
    fn graded_run_keys_from_file_streams_and_skips_bad_lines() {
        let dir = std::env::temp_dir().join(format!("swarm-scores-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("model-scores.jsonl");
        let home = Path::new("/home/u/.swarm");
        let content = format!(
            "{}\nnot-json\n\n{}\n",
            json!({ "resultsDir": "/home/u/.swarm/output/ProjA/Run1" }),
            json!({ "resultsDir": "/home/u/.swarm/runs/ProjB/Run2" }),
        );
        fs::write(&file, content).unwrap();
        let keys = graded_run_keys_from_file(&file, home);
        assert!(keys.contains("proja/run1"));
        assert!(keys.contains("projb/run2"));
        assert_eq!(keys.len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }
}
