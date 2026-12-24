//! Stored results that no longer count: their input was replaced, or their task was edited.

use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::Path;

use serde_json::{Value, json};

use crate::clock;
use crate::results::log::append_run_log;
use crate::results::store::{read_result, write_result};
use crate::scheduler::session::covers;
use crate::task_key::{STALE_FIELD, dependents_closure, deps_of};

/// Tasks whose `when` last came out false, or that owe a result since their own went stale.
/// A task `when` skips stores nothing, so waiting to be judged again does not make its output new.
/// Read before seeding marks anything.
pub fn unsettled_guards(results_dir: &Path, tasks: &[Value]) -> HashSet<String> {
    tasks
        .iter()
        .filter(|t| t.get("when").is_some_and(|w| !w.is_null()))
        .filter_map(|t| t.get("id").and_then(Value::as_str))
        .filter(|id| read_result(results_dir, id).is_none_or(|r| r.get(STALE_FIELD).is_some()))
        .map(str::to_string)
        .collect()
}

/// Everything downstream of `sources`, without the sources themselves.
fn downstream(tasks: &[Value], sources: &HashSet<String>) -> HashSet<String> {
    let direct = tasks
        .iter()
        .filter(|t| deps_of(t).iter().any(|d| sources.contains(d)))
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    dependents_closure(tasks, &direct)
}

/// Mark what the `rerun` tasks feed, plus `asked`, the ones the operator wants redone. Below a
/// guard nothing has changed yet, so an interrupted session there is kept.
pub fn mark_replaced(
    results_dir: &Path,
    tasks: &[Value],
    rerun: &HashSet<String>,
    guards: &HashSet<String>,
    asked: HashSet<String>,
) -> Result<(), String> {
    let mut replaced = downstream(tasks, &rerun.difference(guards).cloned().collect());
    replaced.extend(asked);
    mark_stale(results_dir, &replaced)?;
    for id in rerun.difference(&replaced) {
        if let Some(mut prior) = read_result(results_dir, id)
            && prior.get("ok").and_then(Value::as_bool) == Some(true)
        {
            mark_one(results_dir, id, &mut prior)?;
        }
    }
    Ok(())
}

/// A guard that lets its task run replaces what the tasks below it read while it was skipped.
/// `passed` makes this once per run: a task waiting for a seat is judged on every pass.
pub fn mark_below(
    results_dir: &Path,
    tasks: &[Value],
    task: &Value,
    passed: &mut HashSet<String>,
) -> Result<(), String> {
    let guarded = task.get("when").is_some_and(|w| !w.is_null());
    let Some(id) = task.get("id").and_then(Value::as_str).filter(|_| guarded) else {
        return Ok(());
    };
    if !passed.insert(id.to_string()) {
        return Ok(());
    }
    mark_stale(results_dir, &downstream(tasks, &HashSet::from([id.to_string()])))
}

/// Mark the results of `ids`, and of the children they expand to, as built on input this run
/// is replacing. Written before anything launches: a task that never gets its turn, because the
/// run stopped or crashed first, must not pass its old result off as current next time.
pub fn mark_stale(results_dir: &Path, ids: &HashSet<String>) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut stored: Vec<(String, Value)> = Vec::new();
    for entry in fs::read_dir(results_dir.join("results")).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if let Some(id) = name.strip_suffix(".json").filter(|id| ids.iter().any(|t| covers(t, id)))
            && let Some(prior) = read_result(results_dir, id)
        {
            stored.push((id.to_string(), prior));
        }
    }
    // An attempt whose engine died left a session and no result, or one newer than its result.
    let mut resets: BTreeSet<String> = session_ids(results_dir);
    resets.retain(|id| ids.iter().any(|t| covers(t, id)));
    resets.extend(stored.iter().map(|(id, _)| id.clone()));
    for id in &resets {
        reset_session(results_dir, id)?;
    }
    for (id, prior) in stored.iter_mut().filter(|(_, p)| p.get(STALE_FIELD).is_none()) {
        prior[STALE_FIELD] = json!(true);
        write_result(results_dir, id, prior).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Mark an ok result its own task can no longer reuse, and reset the session that produced it.
/// One already marked is left alone: a session logged since belongs to the re-run replacing it.
pub fn mark_one(results_dir: &Path, id: &str, prior: &mut Value) -> Result<(), String> {
    if prior.get(STALE_FIELD).is_some() {
        return Ok(());
    }
    reset_session(results_dir, id)?;
    prior[STALE_FIELD] = json!(true);
    write_result(results_dir, id, prior).map(|_| ()).map_err(|e| e.to_string())
}

/// Always written before the mark: a crash between the two then repeats the reset next run,
/// where the other order would skip it for good.
fn reset_session(results_dir: &Path, id: &str) -> Result<(), String> {
    let row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "event": "session-reset", "id": id });
    append_run_log(results_dir, &row).map_err(|e| e.to_string())
}

fn session_ids(results_dir: &Path) -> BTreeSet<String> {
    let Ok(log) = File::open(results_dir.join("run.log")) else {
        return BTreeSet::new();
    };
    // Line by line: the log of a long run is large, and only its few session rows matter here.
    BufReader::new(log)
        .split(b'\n')
        .map_while(Result::ok)
        .map(|l| String::from_utf8_lossy(&l).into_owned())
        .filter(|l| l.contains(r#""event":"session""#))
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
        .filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string))
        .collect()
}
