//! Which session a leaf continues, and the live `run.log` rows its stream leaves behind.

use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Value, json};

use crate::clock;
use crate::contracts::identity_of;
use crate::results::log::append_run_log;
use crate::results::store::read_result;
use crate::scheduler::result::TaskRunResult;
use crate::stream::RunnerEvent;
use crate::task_key::{STALE_FIELD, dependents_closure};

/// Each append takes the engine mutation lock, and a busy leaf emits events far faster than
/// a watcher needs them.
const LIVE_ROW_INTERVAL_MS: i64 = 2_000;

/// Turns one leaf's stream events into `run.log` rows. `status` measures quiet time from
/// these rows, and `session` is the only record of the id if the engine dies before settling.
pub struct StreamLog {
    id: String,
    provider: String,
    runner: String,
    last_tokens_ms: Option<i64>,
    last_activity_ms: Option<i64>,
}

fn due(last: &mut Option<i64>, now: i64) -> bool {
    if last.is_some_and(|l| now - l < LIVE_ROW_INTERVAL_MS) {
        return false;
    }
    *last = Some(now);
    true
}

impl StreamLog {
    pub fn new(id: &str, provider: &str, runner: &str) -> Self {
        Self {
            id: id.to_string(),
            provider: provider.to_string(),
            runner: runner.to_string(),
            last_tokens_ms: None,
            last_activity_ms: None,
        }
    }

    pub fn row(&mut self, event: RunnerEvent, now: i64) -> Option<Value> {
        let (kind, field, value) = match event {
            RunnerEvent::Session { session_id } => ("session", "sessionId", json!(session_id)),
            RunnerEvent::Usage { usage, .. } if due(&mut self.last_tokens_ms, now) => {
                ("tokens", "tokens", usage.to_value())
            }
            RunnerEvent::Activity { label, .. } if due(&mut self.last_activity_ms, now) => {
                ("activity", "activity", json!(label))
            }
            // Codex reports usage only when a turn ends, so its messages are the sign of life.
            RunnerEvent::Text { .. } if due(&mut self.last_activity_ms, now) => {
                ("activity", "activity", json!("responding"))
            }
            _ => return None,
        };
        let mut row = json!({
            "ts": clock::ms_to_iso(now),
            "id": self.id,
            "event": kind,
            "provider": self.provider,
            "runner": self.runner,
        });
        row[field] = value;
        Some(row)
    }
}

/// Mark where `--force`, or `--redo` and its dependents, dropped the sessions recorded so far.
/// The marker outlives this run: a leaf that never launches here must still start cold later.
pub fn reset_sessions(
    results_dir: &Path,
    tasks: &[Value],
    force: bool,
    redo: &[String],
) -> Result<(), String> {
    let mark = |extra: Value| {
        let mut row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "event": "session-reset" });
        if extra.is_string() {
            row["id"] = extra;
        }
        append_run_log(results_dir, &row).map_err(|e| e.to_string())
    };
    if force {
        return mark(Value::Null);
    }
    dependents_closure(tasks, &redo.iter().cloned().collect())
        .into_iter()
        .try_for_each(|id| mark(json!(id)))
}

/// A marker without an id covers every leaf; one with an id also covers that task's forEach
/// clones (`parent[0]`) and child-plan leaves (`parent~child`).
fn reset_covers(marker: &Value, id: &str) -> bool {
    let Some(target) = marker.get("id").and_then(Value::as_str) else {
        return true;
    };
    covers(target, id)
}

/// Whether `id` is `target` or one of the children it expands to.
pub fn covers(target: &str, id: &str) -> bool {
    id.strip_prefix(target)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(['[', '~']))
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ResumeChoice {
    pub session_id: Option<String>,
    pub declined: Option<&'static str>,
}

fn session_of(row: &Value) -> Option<&str> {
    row.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// The last session `run.log` names for this leaf since its last reset, and whether one was reset.
fn recorded_session(results_dir: &Path, id: &str) -> (Option<Value>, bool) {
    let bytes = fs::read(results_dir.join("run.log")).unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes);
    let mut session = None;
    for line in text.lines().rev().filter(|l| l.contains(r#""event":"session"#)) {
        let Ok(row) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match row.get("event").and_then(Value::as_str) {
            Some("session-reset") if reset_covers(&row, id) => return (session, true),
            Some("session")
                if session.is_none()
                    && row.get("id").and_then(Value::as_str) == Some(id)
                    && session_of(&row).is_some() =>
            {
                session = Some(row);
            }
            _ => {}
        }
    }
    (session, false)
}

/// Rows written before `numTurns` existed carry the count only inside the raw runner output.
fn completed_no_turns(prior: &Value) -> bool {
    if let Some(n) = prior.get("numTurns").and_then(Value::as_u64) {
        return n == 0;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r#""num_turns"\s*:\s*0\b"#).unwrap());
    prior.get("output").and_then(Value::as_str).is_some_and(|o| re.is_match(o))
}

/// Pick the session a leaf continues. A session belongs to the provider that minted it, and
/// one that completed no turn has nothing to continue.
pub fn choose_resume(results_dir: &Path, task: &Value) -> ResumeChoice {
    let id = task.get("id").and_then(Value::as_str).unwrap_or("leaf");
    let prior = read_result(results_dir, id);
    let current = prior.as_ref().filter(|p| p.get(STALE_FIELD).is_none());
    if current.and_then(|p| p.get("ok")).and_then(Value::as_bool) == Some(true) {
        return ResumeChoice::default();
    }
    // The stored result can predate a reset, or a newer attempt whose engine died before settling.
    let (recorded, was_reset) = recorded_session(results_dir, id);
    let settled = prior.clone().filter(|p| !was_reset && session_of(p).is_some());
    let Some(minted) = recorded.or(settled) else {
        return ResumeChoice::default();
    };
    let declined = match (identity_of(&minted).provider, identity_of(task).provider) {
        (Some(from), Some(to)) if from != to => Some("provider-changed"),
        _ if prior.as_ref().is_some_and(|p| {
            session_of(p).is_none_or(|s| Some(s) == session_of(&minted)) && completed_no_turns(p)
        }) =>
        {
            Some("no-turns")
        }
        _ => None,
    };
    ResumeChoice {
        session_id: declined.is_none().then(|| session_of(&minted).map(str::to_string)).flatten(),
        declined,
    }
}

/// Before an in-run retry or fallback, point the leaf at the session its last attempt left.
pub fn carry_session(task: &mut Value, last: &TaskRunResult) {
    let provider = identity_of(task).provider;
    if last.provider.is_some() && provider.is_some() && last.provider != provider {
        if let Some(map) = task.as_object_mut() {
            map.remove("resume");
        }
        return;
    }
    if last.num_turns != Some(0)
        && let Some(sid) = &last.session_id
    {
        task["resume"] = json!(sid);
    }
}

#[cfg(test)]
#[path = "session_tests.rs"]
mod tests;
