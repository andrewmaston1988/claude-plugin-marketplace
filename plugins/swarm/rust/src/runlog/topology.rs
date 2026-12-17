use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::leaf_ids::{DIGEST_ID, child_id, parse_clone_id};
use crate::runlog::reader::{TaskRow, read_run_log};
use crate::runlog::run_liveness_at;
use crate::waves::wave_depths;

#[derive(Debug, Clone)]
pub struct Topology {
    pub tasks: Vec<TaskRow>,
    pub waves: Vec<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct ReadRun {
    pub dir: PathBuf,
    pub name: String,
    pub project: String,
    pub tasks: Vec<TaskRow>,
    pub waves: Vec<Vec<String>>,
    pub started_ms: Option<i64>,
    pub finished_ms: Option<i64>,
    pub stopped_ms: Option<i64>,
    pub aborted_ms: Option<i64>,
    pub engine_pid: Option<i64>,
    pub digest_path: Option<PathBuf>,
    pub summary_path: Option<PathBuf>,
}

pub fn rollup_state(states: &[&str]) -> String {
    if states.iter().any(|&s| s == "running" || s == "retrying") {
        return "running".to_string();
    }
    if let Some(&bad) = states
        .iter()
        .find(|&&s| s.starts_with("failed") || s.starts_with("blocked"))
    {
        return bad.to_string();
    }
    if let Some(&warn) = states
        .iter()
        .find(|&&s| s == "rate-limited" || s == "quota")
    {
        return warn.to_string();
    }
    if states.iter().all(|&s| s == "ok" || s == "skipped") {
        return "ok".to_string();
    }
    if states.iter().any(|&s| s != "pending") {
        "running".to_string()
    } else {
        "pending".to_string()
    }
}

fn str_array(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn kind_of(def: &Value) -> &'static str {
    if def.get("forEach").is_some_and(|v| !v.is_null()) {
        "forEach"
    } else if def.get("child").is_some_and(|v| !v.is_null()) {
        "manifest"
    } else if def.get("compute").is_some_and(|v| !v.is_null())
        || def.get("integrate").is_some_and(|v| !v.is_null())
        || def
            .get("model")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        "agentless"
    } else {
        "leaf"
    }
}

enum ResolvedId<'a> {
    Task(&'a Value),
    Clone { def: &'a Value, parent: String, container: bool },
    Child { def: &'a Value, node: String, parent: String, upstream: Vec<String> },
    Unknown,
}

fn resolve_task_id<'a>(id: &str, defs: &HashMap<&'a str, &'a Value>) -> ResolvedId<'a> {
    if let Some(&def) = defs.get(id) {
        return ResolvedId::Task(def);
    }
    if let Some(tilde) = id.rfind('~').filter(|&i| i > 0) {
        let node = &id[..tilde];
        let local = &id[tilde + 1..];
        let owner = resolve_task_id(node, defs);
        let (owner_def, parent) = match owner {
            ResolvedId::Task(d) => (Some(d), node.to_string()),
            ResolvedId::Clone { def: d, parent, container: true } => (Some(d), parent),
            _ => (None, String::new()),
        };
        if let Some(od) = owner_def {
            if let Some(child_def) = od
                .get("child")
                .and_then(Value::as_array)
                .and_then(|arr| arr.iter().find(|c| c.get("id").and_then(Value::as_str) == Some(local)))
            {
                return ResolvedId::Child {
                    def: child_def,
                    node: node.to_string(),
                    parent,
                    upstream: str_array(od, "after"),
                };
            }
        }
    }
    if let Some((parent, _)) = parse_clone_id(id) {
        if let Some(&def) = defs.get(parent) {
            return ResolvedId::Clone {
                def,
                parent: parent.to_string(),
                container: def.get("child").is_some_and(|v| !v.is_null()),
            };
        }
    }
    ResolvedId::Unknown
}

/// Port of `topology(tasks, manifest)` (`src/runlog.mjs:217-280`).
pub fn topology(tasks: Vec<TaskRow>, manifest: Option<&Value>) -> Topology {
    let mut defs_order: Vec<(&str, &Value)> = Vec::new();
    let mut defs: HashMap<&str, &Value> = HashMap::new();
    if let Some(arr) = manifest.and_then(|m| m.get("tasks")).and_then(Value::as_array) {
        for t in arr {
            if let Some(id) = t.get("id").and_then(Value::as_str) {
                defs_order.push((id, t));
                defs.insert(id, t);
            }
        }
    }

    let mut rows = tasks;
    let present: HashSet<String> = rows.iter().map(|r| r.id.clone()).collect();
    for (id, d) in &defs_order {
        if !present.contains(*id) {
            rows.push(TaskRow {
                id: (*id).to_string(),
                model: d.get("model").and_then(Value::as_str).unwrap_or("").to_string(),
                provider: d.get("provider").and_then(Value::as_str).map(str::to_string),
                runner: d.get("runner").and_then(Value::as_str).map(str::to_string),
                state: "pending".to_string(),
                duration_ms: None,
                started_ms: None,
                tokens: None,
                num_turns: None,
                last_event_ms: None,
                quiet_ms: None,
                kind: "leaf".to_string(),
                parent: None,
                after: Vec::new(),
                expanded: false,
                depth: 0,
            });
        }
    }

    let all_ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    for r in &mut rows {
        if r.id == DIGEST_ID {
            r.kind = "digest".to_string();
            r.parent = None;
            continue;
        }
        match resolve_task_id(&r.id, &defs) {
            ResolvedId::Child { def, node, parent, upstream } => {
                r.kind = "child".to_string();
                r.parent = Some(parent);
                let local_after = str_array(def, "after");
                r.after = if local_after.is_empty() {
                    upstream
                } else {
                    local_after.into_iter().map(|a| child_id(&node, &a)).collect()
                };
            }
            ResolvedId::Clone { def, parent, container } => {
                r.kind = if container { "container" } else { "clone" }.to_string();
                r.parent = Some(parent);
                r.after = str_array(def, "after");
                if container {
                    let prefix = format!("{}~", r.id);
                    r.expanded = all_ids.iter().any(|x| x.starts_with(&prefix));
                }
            }
            ResolvedId::Task(def) => {
                r.kind = kind_of(def).to_string();
                r.parent = None;
                r.after = str_array(def, "after");
            }
            ResolvedId::Unknown => {
                if let Some(tilde) = r.id.rfind('~').filter(|&i| i > 0) {
                    r.kind = "child".to_string();
                    r.parent = Some(r.id[..tilde].to_string());
                } else {
                    r.kind = "leaf".to_string();
                    r.parent = None;
                }
                r.after.clear();
            }
        }
    }

    let mut sinks: HashMap<String, Vec<String>> = HashMap::new();
    for (id, d) in &defs_order {
        if d.get("forEach").is_none_or(Value::is_null) {
            continue;
        }
        let members: Vec<&TaskRow> = rows
            .iter()
            .filter(|r| r.parent.as_deref() == Some(*id) && !(r.kind == "container" && r.expanded))
            .collect();
        if members.is_empty() {
            continue;
        }
        let depended_on: HashSet<&str> = members
            .iter()
            .flat_map(|m| m.after.iter().map(String::as_str))
            .collect();
        let sink_ids: Vec<String> = members
            .iter()
            .filter(|m| !depended_on.contains(m.id.as_str()))
            .map(|m| m.id.clone())
            .collect();
        sinks.insert((*id).to_string(), sink_ids);
        let member_states: Vec<&str> = members.iter().map(|m| m.state.as_str()).collect();
        let rolled = rollup_state(&member_states);
        if let Some(row) = rows.iter_mut().find(|r| r.id == *id && r.state == "pending") {
            row.state = rolled;
        }
    }

    for r in &mut rows {
        if r.kind != "digest" {
            let parent = r.parent.as_deref().map(str::to_string);
            r.after = r
                .after
                .iter()
                .flat_map(|a| {
                    if parent.as_deref() != Some(a.as_str()) {
                        if let Some(s) = sinks.get(a) {
                            return s.clone();
                        }
                    }
                    vec![a.clone()]
                })
                .collect();
        }
    }
    let non_digest: Vec<String> = rows
        .iter()
        .filter(|x| x.id != DIGEST_ID)
        .map(|x| x.id.clone())
        .collect();
    for r in &mut rows {
        if r.kind == "digest" {
            r.after = non_digest.clone();
        }
    }

    let depths = wave_depths(
        &rows,
        |r| &r.id,
        |r| &r.after,
        |r| {
            let p = r.parent.as_deref()?;
            if defs.get(p).and_then(|d| d.get("forEach")).is_some_and(|v| !v.is_null())
                && matches!(r.kind.as_str(), "clone" | "child" | "container")
            {
                Some(p)
            } else {
                None
            }
        },
    );
    let mut max_depth = 0;
    for r in &mut rows {
        r.depth = depths.get(&r.id).copied().unwrap_or(0);
        if r.depth > max_depth {
            max_depth = r.depth;
        }
    }
    let mut waves: Vec<Vec<String>> = if rows.is_empty() {
        Vec::new()
    } else {
        vec![Vec::new(); max_depth + 1]
    };
    for r in &rows {
        waves[r.depth].push(r.id.clone());
    }
    Topology { tasks: rows, waves }
}

/// Port of `readRun(dir, { now, heartbeatMs })` (`src/runlog.mjs:287-319`).
pub fn read_run(dir: &Path, now: i64, heartbeat_ms: i64) -> Option<ReadRun> {
    let log_path = dir.join("run.log");
    let content = fs::read_to_string(&log_path).ok()?;
    let snap = read_run_log(&content, now);
    let manifest = fs::read_to_string(dir.join("manifest.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
    let topo = topology(snap.tasks, manifest.as_ref());
    let liveness = run_liveness_at(dir, now, heartbeat_ms);
    let optional = |name: &str| {
        let p = dir.join(name);
        p.exists().then_some(p)
    };
    let name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let project = dir
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    Some(ReadRun {
        dir: dir.to_path_buf(),
        name,
        project,
        started_ms: snap.started_ms,
        finished_ms: liveness.finished_ms,
        stopped_ms: liveness.stopped_ms,
        aborted_ms: liveness.aborted_ms,
        engine_pid: snap.engine_pid,
        tasks: topo.tasks,
        waves: topo.waves,
        digest_path: optional("digest.md"),
        summary_path: optional("summary.json"),
    })
}
