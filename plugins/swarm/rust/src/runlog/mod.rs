pub mod reader;
pub mod topology;

#[allow(unused_imports)]
pub use crate::leaf_ids::{child_id, clone_id, parse_clone_id};
#[allow(unused_imports)]
pub use reader::{RunLogSnapshot, TaskRow, read_run_log};
#[allow(unused_imports)]
pub use topology::{
    ReadRun, Topology, read_run, read_run_with_quiet, rollup_state, task_row_to_json, topology,
};

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

use crate::fsx;
use crate::markers::{now_ms, parse_iso_ms};
use crate::results::log::read_heartbeat;
use crate::results::store::read_summary;
use crate::task_key::STALE_FIELD;
use crate::task_state::TaskState;

pub fn result_superseded(state: Option<&TaskState>) -> bool {
    match state {
        None => true,
        Some(s) => s.is_alive(),
    }
}

/// Whether the stored result belongs to an earlier run than the state shown: it is marked stale,
/// or the leaf was blocked or stopped before it launched and kept its last ok result on disk.
pub fn result_outdated(state: Option<&TaskState>, result: Option<&Value>) -> bool {
    let stale = result.is_some_and(|r| r.get(STALE_FIELD).is_some());
    let ok = result.and_then(|r| r.get("ok")).and_then(Value::as_bool) == Some(true);
    result_superseded(state)
        || stale
        || (ok && matches!(state, Some(TaskState::Blocked | TaskState::FailedStopped)))
}

#[derive(Debug, Clone, Default)]
pub struct Liveness {
    pub finished_ms: Option<i64>,
    pub stopped_ms: Option<i64>,
    pub aborted_ms: Option<i64>,
}

impl Liveness {
    pub fn is_ended(&self) -> bool {
        self.finished_ms.is_some() || self.stopped_ms.is_some()
    }

    pub fn is_resolved(&self) -> bool {
        self.finished_ms.is_some() || self.stopped_ms.is_some() || self.aborted_ms.is_some()
    }
}

/// Read `<dir>/run.log` and return the `launcher` string from its latest `run-start` event.
pub fn run_launcher(dir: &Path) -> Option<Option<String>> {
    let text = fs::read_to_string(dir.join("run.log")).ok()?;
    let start = last_run_start_event(&text)?;
    Some(
        start
            .get("launcher")
            .and_then(Value::as_str)
            .map(str::to_string),
    )
}

/// Port of `lastRunStart(text)` from `src/grade-nudge.mjs:26-35`.
pub fn last_run_start_event(text: &str) -> Option<Value> {
    let mut last = None;
    for line in text.split('\n') {
        if !line.contains("\"run-start\"") {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(line) {
            if val.get("event").and_then(Value::as_str) == Some("run-start") {
                last = Some(val);
            }
        }
    }
    last
}

pub fn last_run_start_timing(log_path: &Path) -> Option<i64> {
    let text = fs::read_to_string(log_path).ok()?;
    let event = last_run_start_event(&text)?;
    event.get("ts").and_then(Value::as_str).and_then(parse_iso_ms)
}

struct StartInfo {
    ms: Option<i64>,
    ask: bool,
    /// The ask wrote its end, so a heartbeat that still looks fresh is only its last one.
    ask_ended: bool,
}

fn last_run_start_info(log_path: &Path) -> Option<StartInfo> {
    let text = fs::read_to_string(log_path).ok()?;
    let event = last_run_start_event(&text)?;
    let ask = event.get("ask").and_then(Value::as_str).is_some();
    Some(StartInfo {
        ms: event.get("ts").and_then(Value::as_str).and_then(parse_iso_ms),
        ask,
        ask_ended: ask && text
            .lines()
            .rev()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .find_map(|e| match e.get("event").and_then(Value::as_str) {
                Some("run-end") => Some(e.get("ask").is_some()),
                Some("run-start") => Some(false),
                _ => None,
            })
            .unwrap_or(false),
    })
}

pub fn summary_superseded(finished_ms: Option<i64>, started_ms: Option<i64>) -> bool {
    match (finished_ms, started_ms) {
        (Some(f), Some(s)) => s > f,
        _ => false,
    }
}

/// Port of `runLiveness` from `src/runlog.mjs:389-422` with explicit `now` clock.
pub fn run_liveness_at(dir: &Path, now: i64, heartbeat_ms: i64) -> Liveness {
    let log_path = dir.join("run.log");
    let summary_path = dir.join("summary.json");
    let log_mtime = fsx::mtime_ms(&log_path);
    let summary_mtime = fsx::mtime_ms(&summary_path);

    let mut summary = None;
    let mut after_ask = false;
    if let Some(sm) = summary_mtime {
        let gated_finished = log_mtime.is_none_or(|lm| lm <= sm);
        if gated_finished {
            summary = read_summary(dir);
        } else {
            let start = last_run_start_info(&log_path);
            if let Some(cand) = read_summary(dir) {
                let fin_ms = cand
                    .get("finished")
                    .and_then(Value::as_str)
                    .and_then(parse_iso_ms);
                let superseded = summary_superseded(fin_ms, start.as_ref().and_then(|s| s.ms));
                if !superseded {
                    summary = Some(cand);
                } else if let Some(start) = start.filter(|s| s.ask) {
                    // An ask supersedes the finish only while it works; when its heartbeat
                    // ages the run is finished again, not an engine that died.
                    summary = Some(cand);
                    after_ask = !start.ask_ended;
                }
            }
        }
    }

    if let Some(ref s) = summary {
        if let Some(fin_str) = s.get("finished").and_then(Value::as_str) {
            let fin_ms = parse_iso_ms(fin_str);
            if after_ask {
                let fresh = read_heartbeat(dir)
                    .is_some_and(|h| now - h.mtime_ms < heartbeat_ms * 3);
                if fresh {
                    return Liveness::default();
                }
            }
            if s.get("stopped").and_then(Value::as_bool) == Some(true) {
                return Liveness {
                    finished_ms: None,
                    stopped_ms: fin_ms,
                    aborted_ms: None,
                };
            }
            return Liveness {
                finished_ms: fin_ms,
                stopped_ms: None,
                aborted_ms: None,
            };
        }
    }

    let hb = read_heartbeat(dir);
    if let Some(ref h) = hb {
        if now - h.mtime_ms < heartbeat_ms * 3 {
            return Liveness::default();
        }
    }
    if log_mtime.is_none() && hb.is_none() {
        return Liveness::default();
    }
    Liveness {
        finished_ms: None,
        stopped_ms: None,
        aborted_ms: hb.map(|h| h.mtime_ms).or(log_mtime),
    }
}

pub fn run_liveness(dir: &Path, heartbeat_ms: i64) -> Liveness {
    run_liveness_at(dir, now_ms(), heartbeat_ms)
}

/// Both results roots (`output/` and legacy `runs/`), filtered to those that exist.
pub fn read_roots(home: &Path) -> Vec<PathBuf> {
    [home.join("output"), home.join("runs")]
        .into_iter()
        .filter(|p| p.exists())
        .collect()
}

/// Union of raw project directory keys across `read_roots(home)` (`src/runlog.mjs:324-332`).
pub fn project_keys(home: &Path) -> Vec<String> {
    let mut keys = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for root in read_roots(home) {
        let Ok(entries) = fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if seen.insert(name.to_string()) {
                    keys.push(name.to_string());
                }
            }
        }
    }
    keys
}

#[derive(Debug, Clone)]
pub struct ListedRun {
    pub dir: PathBuf,
    pub project: String,
    pub name: String,
    pub mtime_ms: i64,
    pub started_ms: Option<i64>,
    pub active: bool,
    /// When the engine was last seen alive, for a run whose engine is gone.
    pub aborted_ms: Option<i64>,
    pub stopped_ms: Option<i64>,
}

/// Port of `listRuns(home, { now, heartbeatMs })` (`src/runlog.mjs:342-375`).
pub fn list_runs(home: &Path, now: i64, heartbeat_ms: i64) -> Vec<ListedRun> {
    let mut out = Vec::new();
    for root in read_roots(home) {
        let Ok(projects) = fs::read_dir(&root) else {
            continue;
        };
        for proj_entry in projects.flatten() {
            let Some(project) = proj_entry.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let proj_path = proj_entry.path();
            let Ok(runs) = fs::read_dir(&proj_path) else {
                continue;
            };
            for run_entry in runs.flatten() {
                let Some(name) = run_entry.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                let dir = run_entry.path();
                let log_path = dir.join("run.log");
                let Some(mtime_ms) = fsx::mtime_ms(&log_path) else {
                    continue;
                };
                let liveness = run_liveness_at(&dir, now, heartbeat_ms);
                let finished = liveness.is_ended();
                let active = !finished && liveness.aborted_ms.is_none();
                let started_ms = if active {
                    Some(last_run_start_timing(&log_path).unwrap_or(mtime_ms))
                } else {
                    None
                };
                out.push(ListedRun {
                    dir,
                    project: project.clone(),
                    name,
                    mtime_ms,
                    started_ms,
                    active,
                    aborted_ms: liveness.aborted_ms,
                    stopped_ms: liveness.stopped_ms,
                });
            }
        }
    }
    out.sort_by(|a, b| {
        if a.active != b.active {
            return if a.active {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        let primary = if a.active {
            b.started_ms.unwrap_or(0).cmp(&a.started_ms.unwrap_or(0))
        } else {
            b.mtime_ms.cmp(&a.mtime_ms)
        };
        primary
            .then_with(|| a.project.cmp(&b.project))
            .then_with(|| a.name.cmp(&b.name))
    });
    out
}

/// Every run dir `<root>/<enc>/<name>` across `read_roots(home)`.
pub fn run_dirs(home: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for root in read_roots(home) {
        let Ok(encs) = fs::read_dir(&root) else {
            continue;
        };
        for enc in encs.flatten() {
            let enc_path = enc.path();
            let Ok(runs) = fs::read_dir(&enc_path) else {
                continue;
            };
            for run in runs.flatten() {
                out.push(run.path());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_run_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "swarm-runlog-test-{}-{tag}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parse_iso_ms_handles_millis_and_whole_seconds() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso_ms("1970-01-01T00:00:01.250Z"), Some(1250));
        assert_eq!(parse_iso_ms("2026-12-17T12:00:00.000Z"), Some(1797508800000));
    }

    #[test]
    fn run_liveness_finished_stopped_and_superseded() {
        use serde_json::json;
        let dir = temp_run_dir("fin");
        fs::write(
            dir.join("summary.json"),
            json!({ "finished": "2026-12-17T12:00:00.000Z" }).to_string(),
        )
        .unwrap();
        let l = run_liveness(&dir, 90_000);
        assert!(l.finished_ms.is_some());
        assert!(l.stopped_ms.is_none());
        assert!(l.aborted_ms.is_none());

        fs::write(
            dir.join("summary.json"),
            json!({ "finished": "2026-12-17T12:00:00.000Z", "stopped": true }).to_string(),
        )
        .unwrap();
        let l = run_liveness(&dir, 90_000);
        assert!(l.finished_ms.is_none());
        assert!(l.stopped_ms.is_some());

        std::thread::sleep(std::time::Duration::from_millis(20));
        let event = json!({ "event": "run-start", "ts": "2026-12-17T12:05:00.000Z" });
        fs::write(dir.join("run.log"), format!("{event}\n")).unwrap();
        fs::write(dir.join("heartbeat"), format!("{}", now_ms())).unwrap();
        let l = run_liveness(&dir, 90_000);
        assert!(l.finished_ms.is_none());
        assert!(l.stopped_ms.is_none());
        assert!(l.aborted_ms.is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn read_run_attaches_coverage_event_and_clears_on_run_start() {
        let tmp = swarm_temp_dir("runlog-cov-").unwrap();
        let raw = [
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","tasks":[{"id":"a","model":"sonnet"}]}),
            json!({"ts":"2026-12-20T00:00:02.000Z","event":"coverage","id":"a","status":"incomplete","required":3,"read":1,"missed":["x.rs"]}),
            json!({"ts":"2026-12-20T00:00:03.000Z","id":"a","state":"ok"}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n") + "\n";
        fs::write(tmp.join("run.log"), raw).unwrap();
        let run = read_run_with_quiet(&tmp, 1_797_800_000_000, 60_000, 15_000).unwrap();
        let cov = run.tasks[0].coverage.as_ref().expect("coverage attached");
        assert_eq!(cov.status, "incomplete");
        assert_eq!(cov.required, 3);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_run_updates_model_on_fallback_event() {
        let tmp = swarm_temp_dir("runlog-fb-").unwrap();
        let raw = [
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","tasks":[{"id":"a","model":"sonnet","provider":"claude"}]}),
            json!({"ts":"2026-12-20T00:00:02.000Z","event":"fallback","id":"a","fromModel":"sonnet","toModel":"gpt-6.2-sol","toProvider":"codex"}),
            json!({"ts":"2026-12-20T00:00:03.000Z","id":"a","state":"ok"}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n") + "\n";
        fs::write(tmp.join("run.log"), raw).unwrap();
        let run = read_run_with_quiet(&tmp, 1_797_800_000_000, 60_000, 15_000).unwrap();
        assert_eq!(run.tasks[0].model, "gpt-6.2-sol");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn read_run_log_normalizes_legacy_reused_skipped_and_preserves_guards() {
        let raw = [
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","tasks":[{"id":"reused"},{"id":"guard"},{"id":"zero"}]}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"reused","state":"skipped","durationMs":4500}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"guard","state":"skipped"}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"zero","state":"skipped","durationMs":0}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        let snap = read_run_log(&raw, 1_797_800_000_000);
        assert_eq!(snap.tasks[0].state, TaskState::Ok);
        assert_eq!(snap.tasks[1].state, TaskState::Skipped);
        assert_eq!(snap.tasks[2].state, TaskState::Skipped);
    }

    #[test]
    fn interrupted_ask_on_legacy_reused_task_restores_ok() {
        let tmp = swarm_temp_dir("runlog-ask-legacy-").unwrap();
        fs::write(
            tmp.join("summary.json"),
            json!({"finished": "2026-12-20T00:00:03.000Z", "tasks": []}).to_string(),
        )
        .unwrap();
        let raw = [
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","tasks":[{"id":"a"}]}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"a","state":"skipped","durationMs":4500}),
            json!({"ts":"2026-12-20T00:00:03.000Z","event":"run-end","ok":true}),
            json!({"ts":"2026-12-20T00:00:04.000Z","event":"run-start","ask":"a","pid":123}),
            json!({"ts":"2026-12-20T00:00:05.000Z","id":"a","state":"running"}),
        ]
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n")
            + "\n";
        fs::write(tmp.join("run.log"), raw).unwrap();
        let run = read_run_with_quiet(&tmp, 1_797_800_000_000, 60_000, 15_000).unwrap();
        assert_eq!(run.tasks[0].state, TaskState::Ok);
        assert_eq!(run.by_state().get("ok").and_then(Value::as_u64), Some(1));
        assert!(run.by_state().get("skipped").is_none());
        let _ = fs::remove_dir_all(&tmp);
    }
}
