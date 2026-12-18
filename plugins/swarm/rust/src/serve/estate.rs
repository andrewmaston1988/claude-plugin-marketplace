use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

/// Port of `filterRuns(rows, { finishedPerProject, expanded })` (`src/serve/estate.mjs:85-97`).
pub fn filter_runs(
    rows: &[Value],
    finished_per_project: usize,
    expanded: &HashSet<String>,
) -> (Vec<Value>, Map<String, Value>) {
    let mut totals: HashMap<String, usize> = HashMap::new();
    for r in rows {
        if !r.get("active").and_then(Value::as_bool).unwrap_or(false) {
            let group = r
                .get("group")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            *totals.entry(group).or_insert(0) += 1;
        }
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut picked = Vec::new();
    for r in rows {
        if r.get("active").and_then(Value::as_bool).unwrap_or(false) {
            picked.push(r.clone());
            continue;
        }
        let group = r
            .get("group")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if expanded.contains(&group) {
            picked.push(r.clone());
            continue;
        }
        let n = seen.entry(group).or_insert(0);
        if *n < finished_per_project {
            picked.push(r.clone());
        }
        *n += 1;
    }
    let mut finished_totals = Map::new();
    for (k, v) in totals {
        finished_totals.insert(k, Value::from(v as u64));
    }
    (picked, finished_totals)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn filter_runs_caps_finished_per_group_and_respects_expanded() {
        let rows = vec![
            json!({"name": "a1", "group": "g1", "active": true}),
            json!({"name": "f1", "group": "g1", "active": false}),
            json!({"name": "f2", "group": "g1", "active": false}),
            json!({"name": "f3", "group": "g2", "active": false}),
            json!({"name": "f4", "group": "g2", "active": false}),
        ];
        let mut exp = HashSet::new();
        exp.insert("g2".to_string());
        let (picked, totals) = filter_runs(&rows, 1, &exp);
        assert_eq!(picked.len(), 4);
        assert_eq!(totals.get("g1"), Some(&json!(2)));
        assert_eq!(totals.get("g2"), Some(&json!(2)));
    }
}
