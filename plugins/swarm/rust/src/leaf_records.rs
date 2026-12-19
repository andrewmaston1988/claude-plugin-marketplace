use serde_json::Value;
use std::fs;
use std::path::Path;

use crate::clock::parse_iso_ms;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeafProc {
    pub pid: u32,
    pub created_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeafRecord {
    pub id: String,
    pub pid: u32,
    pub started_ms: i64,
    pub corr: Option<String>,
    pub host: Option<String>,
    pub settled_ms: Option<i64>,
    pub end_ms: Option<i64>,
    pub reaped: bool,
    pub tree: Vec<LeafProc>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LeafRecordsResult {
    pub records: Vec<LeafRecord>,
    pub reap_failed: Vec<String>,
}

fn extract_ts_ms(line: &str) -> Option<i64> {
    let idx = line.find("\"ts\":\"")?;
    let rest = &line[idx + 6..];
    let end = rest.find('"')?;
    parse_iso_ms(&rest[..end])
}

/// Port of `readLeafRecords` (`src/leaf-records.mjs:10-53`).
pub fn read_leaf_records(dir: &Path, heartbeat_ms: i64) -> LeafRecordsResult {
    let Ok(text) = fs::read_to_string(dir.join("run.log")) else {
        return LeafRecordsResult::default();
    };
    let mut records: Vec<LeafRecord> = Vec::new();
    let mut reap_failed: Vec<String> = Vec::new();
    let mut epoch_from: usize = 0;
    let mut last_line = "";

    for line in text.split('\n') {
        if line.is_empty() {
            continue;
        }
        let previous = last_line;
        last_line = line;

        if line.contains("\"event\":\"leaf-tree\"") {
            let Ok(e) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let Some(id) = e.get("id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(rec) = records.iter_mut().rev().find(|r| r.id == id)
                && let Some(procs) = e.get("procs").and_then(Value::as_array)
            {
                for p in procs {
                    if let (Some(pid), Some(created)) = (
                        p.get("pid").and_then(Value::as_u64),
                        p.get("createdMs").and_then(Value::as_i64),
                    ) {
                        rec.tree.push(LeafProc {
                            pid: pid as u32,
                            created_ms: created,
                        });
                    }
                }
            }
            continue;
        }

        if !line.contains("\"event\":\"leaf-")
            && !line.contains("\"event\":\"reap-failed")
            && !line.contains("\"event\":\"run-start")
        {
            continue;
        }
        let Ok(e) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let event = e.get("event").and_then(Value::as_str).unwrap_or("");
        match event {
            "run-start" => {
                let next_start = e.get("ts").and_then(Value::as_str).and_then(parse_iso_ms);
                let last_ts = extract_ts_ms(previous);
                for r in &mut records[epoch_from..] {
                    if r.settled_ms.is_some() {
                        continue;
                    }
                    let mut bound: Option<i64> = next_start;
                    if let Some(lt) = last_ts {
                        let b = lt.saturating_add(heartbeat_ms.saturating_mul(2));
                        bound = Some(bound.map_or(b, |cur| cur.min(b)));
                    }
                    if let Some(b) = bound {
                        r.end_ms = Some(r.started_ms.max(b));
                    }
                }
                epoch_from = records.len();
            }
            "leaf-spawn" => {
                if let (Some(id), Some(pid), Some(started_ms)) = (
                    e.get("id").and_then(Value::as_str),
                    e.get("pid").and_then(Value::as_u64),
                    e.get("startedMs").and_then(Value::as_i64),
                ) {
                    records.push(LeafRecord {
                        id: id.to_string(),
                        pid: pid as u32,
                        started_ms,
                        corr: e
                            .get("corr")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        host: e
                            .get("host")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        settled_ms: None,
                        end_ms: None,
                        reaped: false,
                        tree: Vec::new(),
                    });
                }
            }
            "leaf-settle" => {
                if let Some(id) = e.get("id").and_then(Value::as_str) {
                    if let Some(open) = records
                        .iter_mut()
                        .rev()
                        .find(|r| r.id == id && r.settled_ms.is_none())
                    {
                        open.settled_ms = e.get("settledMs").and_then(Value::as_i64);
                    }
                    if e.get("reaped").and_then(Value::as_bool) == Some(true) {
                        for r in &mut records {
                            if r.id == id {
                                r.reaped = true;
                            }
                        }
                    }
                }
            }
            "reap-failed" => {
                if let Some(ids) = e.get("ids").and_then(Value::as_array) {
                    for id in ids.iter().filter_map(Value::as_str) {
                        if !reap_failed.iter().any(|x| x == id) {
                            reap_failed.push(id.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
    }

    LeafRecordsResult {
        records,
        reap_failed,
    }
}
