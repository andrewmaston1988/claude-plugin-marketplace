//! Results that no longer count although their task's own definition is unchanged.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use serde_json::{Value, json};

use crate::clock;
use crate::results::log::append_run_log;
use crate::results::store::{read_result, write_result};
use crate::scheduler::session::covers;
use crate::task_key::STALE_FIELD;

/// Mark the results of `ids`, and of the children they expand to, as built on input this run
/// is replacing. Written before anything launches: a task that never gets its turn, because the
/// run stopped or crashed first, must not pass its old result off as current next time.
pub fn mark_stale(results_dir: &Path, ids: &HashSet<String>) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    let Ok(entries) = fs::read_dir(results_dir.join("results")) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_suffix(".json").filter(|id| ids.iter().any(|t| covers(t, id))) else {
            continue;
        };
        let Some(mut prior) = read_result(results_dir, id) else {
            continue;
        };
        mark_one(results_dir, id, &mut prior)?;
    }
    Ok(())
}

/// Mark one stored result, and reset its session: that conversation answered the old input or
/// definition, whether it ended ok or failed.
pub fn mark_one(results_dir: &Path, id: &str, prior: &mut Value) -> Result<(), String> {
    if prior.get(STALE_FIELD).is_some() {
        return Ok(());
    }
    prior[STALE_FIELD] = json!(true);
    write_result(results_dir, id, prior).map_err(|e| e.to_string())?;
    let row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "event": "session-reset", "id": id });
    append_run_log(results_dir, &row).map_err(|e| e.to_string())
}
