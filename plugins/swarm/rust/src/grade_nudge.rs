use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::results::waiver_path;
use crate::runlog::{last_run_start_event, run_dirs, run_liveness};
use crate::scores::canonical_run_key;

pub struct UngradedRun {
    pub dir: PathBuf,
    pub key: String,
    pub launcher: Option<String>,
}

/// Port of `ungradedRuns` from `src/grade-nudge.mjs:66-90` preserving cheap-predicate order.
pub fn ungraded_runs(
    home: &Path,
    graded: &HashSet<String>,
    heartbeat_ms: i64,
) -> Vec<UngradedRun> {
    let mut out = Vec::new();
    for dir in run_dirs(home) {
        let dir_str = dir.to_string_lossy();
        let Some(key) = canonical_run_key(&dir_str, home) else {
            continue;
        };
        if graded.contains(&key) {
            continue;
        }
        if waiver_path(&dir).exists() {
            continue;
        }
        let has_result_json = fs::read_dir(dir.join("results"))
            .ok()
            .is_some_and(|rd| {
                rd.flatten()
                    .any(|e| e.file_name().to_string_lossy().ends_with(".json"))
            });
        if !has_result_json {
            continue;
        }
        let live = run_liveness(&dir, heartbeat_ms);
        if live.finished_ms.is_none() && live.stopped_ms.is_none() {
            continue;
        }
        let Ok(text) = fs::read_to_string(dir.join("run.log")) else {
            continue;
        };
        let Some(start) = last_run_start_event(&text) else {
            continue;
        };
        let launcher = start
            .get("launcher")
            .and_then(Value::as_str)
            .map(str::to_string);
        out.push(UngradedRun { dir, key, launcher });
    }
    out
}

pub fn decide_grade_nudge(
    config: &Value,
    runs: &[UngradedRun],
    graded: &HashSet<String>,
    session_id: &str,
    cli: &Path,
) -> Option<String> {
    if config
        .get("grading")
        .and_then(|g| g.get("enabled"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return None;
    }
    if session_id.is_empty() {
        return None;
    }
    let mine: Vec<&UngradedRun> = runs
        .iter()
        .filter(|r| r.launcher.as_deref() == Some(session_id) && !graded.contains(&r.key))
        .collect();
    if mine.is_empty() {
        return None;
    }
    Some(grade_nudge_reason(&mine, cli))
}

fn grade_nudge_reason(runs: &[&UngradedRun], cli: &Path) -> String {
    let one = runs.len() == 1;
    let mut lines = vec![
        format!(
            "{} swarm run{} this session dispatched {} no rows in the grading store (grading.enabled is on) — ungraded evidence never reaches `swarm perf`, which then decays back into routing by remembered incidents.",
            runs.len(),
            if one { "" } else { "s" },
            if one { "has" } else { "have" }
        ),
        "Grade each results dir: fill every universal aspect 1-10, drop `grades` on rows whose leaf produced no output, then `swarm grade --file` the grades.json it prints.".to_string(),
    ];
    for r in runs {
        lines.push(format!(
            "  node {} grade --init {}",
            cli.display(),
            r.dir.display()
        ));
    }
    lines.push(
        "Not worth grading? `swarm grade --waive <dir> --reason \"<why>\"` — this asks every turn until each run is graded or waived.".to_string(),
    );
    lines.join("\n")
}
