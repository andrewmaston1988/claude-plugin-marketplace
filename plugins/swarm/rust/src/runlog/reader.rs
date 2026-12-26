use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use ts_rs::TS;

use crate::contracts::infer_stored_identity;
use crate::jsonl::parse_json_lines;
use crate::leaf_ids::clone_id;
use crate::markers::parse_iso_ms;
use crate::task_state::TaskState;
use crate::tokens::Tokens;

/// Canonical coverage summary emitted by `/api/runs/:project/:name` and exported to
/// TypeScript via `ts-rs` (`serve::api_types`). Rust owns the warning strings so the
/// dashboard renders them directly without re-implementing threshold logic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CoverageSummary {
    pub status: String,
    #[ts(type = "number")]
    pub required: u64,
    #[ts(type = "number")]
    pub read: u64,
    #[serde(default)]
    pub missed: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retried: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub short_warning: Option<String>,
}

impl CoverageSummary {
    pub fn from_value(src: &Value) -> Self {
        let status = src
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let required = src.get("required").and_then(Value::as_u64).unwrap_or(0);
        let read = src.get("read").and_then(Value::as_u64).unwrap_or(0);
        let missed = src
            .get("missed")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let retried = src.get("retried").and_then(Value::as_bool);
        let incomplete = required > 0 && read < required;
        let warning = incomplete.then(|| format!("read {read} of {required} required files"));
        let short_warning = incomplete.then(|| format!("{read}/{required}"));
        Self {
            status,
            required,
            read,
            missed,
            retried,
            warning,
            short_warning,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TaskRow {
    pub id: String,
    pub model: String,
    pub provider: Option<String>,
    pub runner: Option<String>,
    pub provider_inferred: bool,
    pub runner_inferred: bool,
    pub state: TaskState,
    pub duration_ms: Option<i64>,
    pub started_ms: Option<i64>,
    pub tokens: Option<Tokens>,
    pub num_turns: Option<u64>,
    pub activity: Option<Value>,
    pub coverage: Option<CoverageSummary>,
    pub last_event_ms: Option<i64>,
    pub quiet_ms: Option<i64>,
    pub kind: String,
    pub parent: Option<String>,
    pub after: Vec<String>,
    pub expanded: bool,
    pub depth: usize,
}

#[derive(Debug, Clone)]
pub struct RunLogSnapshot {
    pub started_ms: Option<i64>,
    pub engine_pid: Option<i64>,
    pub tasks: Vec<TaskRow>,
    /// The leaf of the last ask and the state it had before, for an ask that died part way.
    pub before_ask: Option<(String, TaskState)>,
}

#[derive(Debug, Clone)]
struct RosterItem {
    id: String,
    model: String,
    provider: Option<String>,
    runner: Option<String>,
    provider_inferred: bool,
    runner_inferred: bool,
}

fn roster_item_from_value(v: &Value) -> Option<RosterItem> {
    if let Some(id) = v.as_str() {
        return Some(RosterItem {
            id: id.to_string(),
            model: "?".to_string(),
            provider: None,
            runner: None,
            provider_inferred: false,
            runner_inferred: false,
        });
    }
    let obj = v.as_object()?;
    let id = obj.get("id").and_then(Value::as_str)?.to_string();
    let model = obj
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let inferred = infer_stored_identity(if model.is_empty() { None } else { Some(&model) });
    let explicit_provider = obj
        .get("provider")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let explicit_runner = obj
        .get("runner")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let provider_inferred = explicit_provider.is_none() && inferred.provider.is_some();
    let runner_inferred = explicit_runner.is_none() && inferred.runner.is_some();
    let provider = explicit_provider.or_else(|| inferred.provider.map(str::to_string));
    let runner = explicit_runner.or_else(|| inferred.runner.map(str::to_string));
    Some(RosterItem {
        id,
        model,
        provider,
        runner,
        provider_inferred,
        runner_inferred,
    })
}

fn parse_ts_or(v: &Value, now: i64) -> i64 {
    v.get("ts")
        .and_then(Value::as_str)
        .and_then(parse_iso_ms)
        .unwrap_or(now)
}

/// Legacy `run.log` files logged reused results as `skipped` with a positive `durationMs`.
fn normalize_legacy_state(st: TaskState, duration_ms: Option<i64>) -> TaskState {
    if st == TaskState::Skipped && duration_ms.is_some_and(|d| d > 0) {
        TaskState::Ok
    } else {
        st
    }
}

/// Port of `readRunLog(content, { now })` (`src/runlog.mjs:41-169`).
pub fn read_run_log(content: &str, now: i64) -> RunLogSnapshot {
    let mut roster: Vec<RosterItem> = Vec::new();
    let mut started_ms: Option<i64> = None;
    let mut engine_pid: Option<i64> = None;
    let mut state: HashMap<String, TaskState> = HashMap::new();
    let mut tokens: HashMap<String, Tokens> = HashMap::new();
    let mut turns: HashMap<String, u64> = HashMap::new();
    let mut durations: HashMap<String, i64> = HashMap::new();
    let mut running_since: HashMap<String, i64> = HashMap::new();
    let mut activity: HashMap<String, Value> = HashMap::new();
    let mut coverage: HashMap<String, CoverageSummary> = HashMap::new();
    let mut last_event: HashMap<String, i64> = HashMap::new();

    let mut before_ask: Option<(String, TaskState)> = None;
    for entry in parse_json_lines(content) {
        let ev = entry.get("event").and_then(Value::as_str);
        if ev == Some("run-start") {
            // An ask resumes one leaf inside the run it already finished: it starts no new
            // run, so the roster, states and totals carry over and only the pid changes.
            let ask = entry.get("ask").and_then(Value::as_str);
            engine_pid = entry.get("pid").and_then(Value::as_i64);
            // An earlier ask that was killed left its leaf reading as running.
            if let Some((id, was)) = before_ask.take()
                && state.get(&id).is_some_and(TaskState::is_running)
            {
                state.insert(id, was);
            }
            before_ask = ask.and_then(|id| {
                let prev = state.get(id)?.clone();
                let normalized = normalize_legacy_state(prev, durations.get(id).copied());
                Some((id.to_string(), normalized))
            });
            if ask.is_some() {
                continue;
            }
            roster = entry
                .get("tasks")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(roster_item_from_value).collect())
                .unwrap_or_default();
            started_ms = Some(parse_ts_or(&entry, now));
            state.clear();
            tokens.clear();
            turns.clear();
            durations.clear();
            running_since.clear();
            activity.clear();
            coverage.clear();
            last_event.clear();
            continue;
        }
        if ev == Some("expand") {
            let parent_id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let count = entry.get("clones").and_then(Value::as_u64).unwrap_or(0) as usize;
            let model = entry
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("?")
                .to_string();
            let provider = entry
                .get("provider")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let runner = entry
                .get("runner")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let rows: Vec<RosterItem> = (0..count)
                .map(|i| RosterItem {
                    id: clone_id(parent_id, i),
                    model: model.clone(),
                    provider: provider.clone(),
                    runner: runner.clone(),
                    provider_inferred: false,
                    runner_inferred: false,
                })
                .collect();
            let pos = roster
                .iter()
                .position(|r| r.id == parent_id)
                .map_or(roster.len(), |i| i + 1);
            roster.splice(pos..pos, rows);
            continue;
        }
        if ev == Some("expand-manifest") {
            let parent_id = entry.get("id").and_then(Value::as_str).unwrap_or("");
            let rows: Vec<RosterItem> = entry
                .get("children")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|c| {
                            let id = c.get("id").and_then(Value::as_str)?.to_string();
                            let model = c
                                .get("model")
                                .and_then(Value::as_str)
                                .unwrap_or("?")
                                .to_string();
                            let provider = c
                                .get("provider")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string);
                            let runner = c
                                .get("runner")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string);
                            Some(RosterItem {
                                id,
                                model,
                                provider,
                                runner,
                                provider_inferred: false,
                                runner_inferred: false,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let pos = roster
                .iter()
                .position(|r| r.id == parent_id)
                .map_or(roster.len(), |i| i + 1);
            roster.splice(pos..pos, rows);
            continue;
        }
        if ev == Some("leaf-tree") {
            continue;
        }
        let Some(id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        if let Some(row) = roster.iter_mut().find(|r| r.id == id) {
            if ev == Some("fallback") {
                if let Some(fb_model) = entry
                    .get("toModel")
                    .or_else(|| entry.get("to"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    row.model = fb_model.to_string();
                    row.provider = entry
                        .get("toProvider")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    row.runner = None;
                }
            }
            if let Some(p) = entry
                .get("provider")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                row.provider = Some(p.to_string());
            }
            if let Some(r) = entry
                .get("runner")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                row.runner = Some(r.to_string());
            }
            let inferred = infer_stored_identity(Some(&row.model));
            if row.provider.is_none() {
                row.provider = inferred.provider.map(str::to_string);
            }
            if row.runner.is_none() {
                row.runner = inferred.runner.map(str::to_string);
            }
        }
        let ts = parse_ts_or(&entry, now);
        last_event.insert(id.to_string(), ts);
        if ev == Some("tokens") {
            if let Some(tok) = entry.get("tokens").and_then(Tokens::from_value) {
                tokens.insert(id.to_string(), tok);
            }
        } else if ev == Some("activity") {
            if let Some(act) = entry.get("activity") {
                activity.insert(id.to_string(), act.clone());
            }
        } else if ev == Some("coverage") {
            let src = entry
                .get("coverage")
                .filter(|v| v.is_object())
                .unwrap_or(&entry);
            coverage.insert(id.to_string(), CoverageSummary::from_value(src));
        } else if let Some(st_raw) = entry.get("state").and_then(Value::as_str) {
            let st = TaskState::parse(st_raw);
            let was = state.insert(id.to_string(), st.clone());
            if st == TaskState::Running {
                // The retry note is over, but the leaf has been going since its first attempt.
                activity.remove(id);
                // One held for memory shows as retrying before it has ever run.
                if was != Some(TaskState::Retrying) || !running_since.contains_key(id) {
                    running_since.insert(id.to_string(), ts);
                }
            } else if !st.is_alive() {
                activity.remove(id);
            }
            if let Some(d) = entry.get("durationMs").and_then(Value::as_i64) {
                durations.insert(id.to_string(), d);
            }
            if let Some(tok) = entry.get("tokens").and_then(Tokens::from_value) {
                tokens.insert(id.to_string(), tok);
            }
            if let Some(t) = entry.get("numTurns").and_then(Value::as_u64) {
                turns.insert(id.to_string(), t);
            }
        }
    }

    let tasks = roster
        .into_iter()
        .map(|item| {
            let duration_ms = durations.get(&item.id).copied();
            let raw_st = state
                .get(&item.id)
                .cloned()
                .unwrap_or(TaskState::Pending);
            let st = normalize_legacy_state(raw_st, duration_ms);
            let last = last_event.get(&item.id).copied();
            let quiet_ms = if st == TaskState::Running {
                last.map(|l| now - l)
            } else {
                None
            };
            TaskRow {
                id: item.id.clone(),
                model: item.model,
                provider: item.provider,
                runner: item.runner,
                provider_inferred: item.provider_inferred,
                runner_inferred: item.runner_inferred,
                state: st,
                duration_ms,
                started_ms: running_since.get(&item.id).copied(),
                tokens: tokens.get(&item.id).copied(),
                num_turns: turns.get(&item.id).copied(),
                activity: activity.get(&item.id).cloned(),
                coverage: coverage.get(&item.id).cloned(),
                last_event_ms: last,
                quiet_ms,
                kind: "leaf".to_string(),
                parent: None,
                after: Vec::new(),
                expanded: false,
                depth: 0,
            }
        })
        .collect();

    RunLogSnapshot {
        started_ms,
        engine_pid,
        tasks,
        before_ask,
    }
}
