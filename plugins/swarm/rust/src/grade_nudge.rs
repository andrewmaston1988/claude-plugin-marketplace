use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::results::waiver_path;
use crate::runlog::{run_dirs, run_launcher, run_liveness};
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
        if !run_liveness(&dir, heartbeat_ms).is_ended() {
            continue;
        }
        let Some(launcher) = run_launcher(&dir) else {
            continue;
        };
        out.push(UngradedRun { dir, key, launcher });
    }
    out
}

/// How many of this run's leaves still owe a grade; `None` when grading is off, or the run is
/// already graded or excused.
pub fn run_gradeable(cfg: &Value, home: &Path, dir: &Path) -> Option<u64> {
    if cfg.pointer("/grading/enabled").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let key = canonical_run_key(&dir.to_string_lossy(), home)?;
    let graded = crate::scores::graded_run_keys_from_file(&crate::scores::scores_path(home), home);
    if graded.contains(&key) || waiver_path(dir).exists() {
        return None;
    }
    let count = crate::leaf_list::list_leaves_from(dir, true).len() as u64;
    (count > 0).then_some(count)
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
            "  \"{}\" grade --init {}",
            cli.display(),
            r.dir.display()
        ));
    }
    lines.push(
        "Not worth grading? `swarm grade --waive <dir> --reason \"<why>\"` — this asks every turn until each run is graded or waived.".to_string(),
    );
    lines.join("\n")
}
