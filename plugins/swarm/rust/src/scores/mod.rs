use serde_json::Value;
use std::collections::HashSet;
use std::fs;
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
