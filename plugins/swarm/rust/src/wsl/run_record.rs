//! What a run that executes in WSL leaves behind for its requester: `wsl.json`, naming where it
//! ran and which clones it used, and the finished branches the requester fetches back.
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio::sync::mpsc;

use crate::tree_records::list_tree_records;
use crate::wsl::protocol::ExecFrame;
use crate::wsl_record::{read_wsl_record, write_wsl_record};

/// The service hands the engine its record here; the engine files it once it owns the run dir.
pub const RECORD_ENV: &str = "SWARM_WSL_RECORD";

const DIR_LINE: &str = "resultsDir: ";

/// `repos` is each clone's `(name, logical path)`.
pub fn record_for(repos: &[(String, String)]) -> Value {
    let map: Vec<Value> =
        repos.iter().map(|(name, logical)| json!({ "name": name, "logical": logical })).collect();
    json!({ "host": crate::host::current_host_id(), "pathMap": map })
}

/// Filed at the claim, not at the end, so a run whose service dies still says where it ran.
pub fn file_record(results_dir: &Path, raw: &str) -> Result<(), String> {
    let mut record: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    // A resume may use fewer repos; branches from the earlier attempt still need their clone.
    if let Some(earlier) = read_wsl_record(results_dir)?
        && let Some(old) = earlier.get("pathMap").and_then(Value::as_array)
        && let Some(map) = record.get_mut("pathMap").and_then(Value::as_array_mut)
    {
        for entry in old {
            if !map.iter().any(|m| m.get("name") == entry.get("name")) {
                map.push(entry.clone());
            }
        }
    }
    write_wsl_record(results_dir, &record).map_err(|e| e.to_string())
}

/// The kept branches of a settled run, grouped by the clone that holds them.
pub fn branch_transfers(results_dir: &Path, clone_root: &Path) -> Result<Vec<Value>, String> {
    let Some(record) = read_wsl_record(results_dir)? else {
        return Ok(Vec::new());
    };
    let summary = crate::results::store::read_summary(results_dir).unwrap_or(Value::Null);
    let mut kept: Vec<String> = summary
        .get("worktreesKept")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|w| w.get("branch").and_then(Value::as_str).map(str::to_string))
        .collect();
    // A run that ended in an engine error wrote no summary; its tree records still name theirs.
    for branch in list_tree_records(results_dir).into_iter().filter_map(|t| t.branch) {
        if !kept.contains(&branch) {
            kept.push(branch);
        }
    }
    let mut out = Vec::new();
    if kept.is_empty() {
        return Ok(out);
    }
    for entry in record.get("pathMap").and_then(Value::as_array).into_iter().flatten() {
        let (Some(name), Some(logical)) = (
            entry.get("name").and_then(Value::as_str),
            entry.get("logical").and_then(Value::as_str),
        ) else {
            continue;
        };
        let clone = crate::wsl::repos::clone_path(clone_root, name).map_err(|e| e.to_string())?;
        // The clone's own tag says whose it is; the record is a file anyone can edit.
        let logical = crate::wsl::repos::clone_identity(&clone).unwrap_or_else(|| logical.to_string());
        let refs = crate::git::git(&["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"], &clone);
        let tips: std::collections::HashMap<&str, &str> = refs
            .stdout
            .lines()
            .filter_map(|l| l.split_once(" refs/heads/").map(|(sha, branch)| (branch, sha)))
            .collect();
        let branches: Vec<Value> = kept
            .iter()
            .filter_map(|b| tips.get(b.as_str()).map(|sha| json!({ "branch": b, "sha": sha })))
            .collect();
        if !branches.is_empty() {
            out.push(json!({ "repo": name, "logical": logical, "branches": branches }));
        }
    }
    Ok(out)
}

/// Whether a finished command leaves branches to hand back: a run, an ask, or a wait that saw
/// the run settle. A preview dispatches nothing.
pub fn hands_back(cmd: &str, argv: &[String], code: i32) -> bool {
    match cmd {
        "run" => argv.iter().any(|a| a == "--confirm"),
        "ask" => true,
        "wait" => matches!(code, 0 | 1),
        _ => false,
    }
}

/// Passes the engine's frames on, and resolves to the results dir it named last.
pub fn watch_results_dir(
    emit: mpsc::UnboundedSender<ExecFrame>,
) -> (mpsc::UnboundedSender<ExecFrame>, tokio::task::JoinHandle<Option<PathBuf>>) {
    let (tx, mut rx) = mpsc::unbounded_channel::<ExecFrame>();
    let task = tokio::spawn(async move {
        let mut dir = None;
        while let Some(frame) = rx.recv().await {
            if let ExecFrame::Line { s, line } = &frame
                && s == "out"
                && let Some(named) = line.strip_prefix(DIR_LINE)
            {
                dir = Some(PathBuf::from(named.trim()));
            }
            let _ = emit.send(frame);
        }
        dir
    });
    (tx, task)
}
