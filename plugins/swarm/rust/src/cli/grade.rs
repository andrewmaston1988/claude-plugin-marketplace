use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::aspects::{GRADED_OUTCOMES, OUTCOMES, UNIVERSAL};
use crate::clock;
use crate::error::Error;
use crate::flags::{get_flag, get_flags};
use crate::fsx;
use crate::leaf_list::list_leaves_from;
use crate::results::store::{read_manifest, read_result, read_summary};
use crate::scores::{read_rows, scores_path};
use crate::ui;

const KNOWN_DOMAINS: &[&str] = &[
    "rust", "node", "python", "docs", "visual", "android", "web", "godot", "shell", "sql", "infra",
];

/// Why `grade --init` found nothing to grade: a stale leaf has a result but its input was
/// replaced, so naming only agentless nodes would blame the wrong thing.
fn no_gradeable_message(dir: &Path) -> String {
    let found = list_leaves_from(dir, false);
    let stale = found
        .iter()
        .filter(|l| l.result.get(crate::task_key::STALE_FIELD).is_some())
        .count();
    let reason = if !found.is_empty() && stale == found.len() {
        "every leaf there is stale (its input was replaced), so there is nothing to grade".to_string()
    } else if stale > 0 {
        format!(
            "{stale} leaf/leaves there are stale (their input was replaced) and the rest are agentless nodes, which carry no model"
        )
    } else {
        "agentless nodes carry no model".to_string()
    };
    format!(
        "swarm: no gradeable leaves with results in {} — {reason}. To excuse it, run: swarm grade --waive \"{}\" --reason \"<why>\"",
        dir.display(),
        dir.display()
    )
}

fn cmd_init(dir_arg: &str) -> Result<i32, Error> {
    let dir = PathBuf::from(dir_arg);
    if read_summary(&dir).is_none() {
        ui::err(&format!("swarm: no summary.json at {}", dir.display()));
        return Ok(1);
    }
    let leaves = list_leaves_from(&dir, true);
    if leaves.is_empty() {
        ui::err(&no_gradeable_message(&dir));
        return Ok(1);
    }
    let mut rows = Vec::new();
    for leaf in leaves {
        let ok = leaf.result.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let outcome = if ok { "completed" } else { "failed" };
        let mut grades = Map::new();
        for a in UNIVERSAL {
            grades.insert((*a).to_string(), Value::Null);
        }
        rows.push(json!({
            "leaf": leaf.id,
            "model": leaf.model.unwrap_or_default(),
            "domain": "",
            "task": "<fill-in>",
            "outcome": outcome,
            "grades": Value::Object(grades),
            "note": "",
        }));
    }
    let out_path = dir.join("grades.json");
    let doc = json!({
        "resultsDir": dir.to_string_lossy(),
        "session": "<fill-in>",
        "rows": rows,
    });
    fsx::write_text_atomic(&out_path, &crate::json::to_pretty_js(&doc))?;
    ui::out(&out_path.to_string_lossy());
    ui::out(&format!(
        "{} gradeable leaf/leaves. Grade the four universal aspects 1-10 on every row; then:\n  swarm grade --file {}",
        rows.len(),
        out_path.display()
    ));
    Ok(0)
}

fn cmd_waive(dir_arg: &str, reason: Option<&str>) -> Result<i32, Error> {
    let dir = PathBuf::from(dir_arg);
    if !dir.exists() {
        ui::err(&format!("swarm: no such resultsDir: {}", dir.display()));
        return Ok(1);
    }
    let reason = reason.map(str::trim).filter(|s| !s.is_empty());
    let Some(reason) = reason else {
        ui::err("swarm: grade --waive requires --reason <why>");
        return Ok(1);
    };
    let waiver_path = crate::results::waiver_path(&dir);
    let doc = json!({
        "waivedAt": clock::ms_to_iso(clock::now_ms()),
        "reason": reason,
    });
    fsx::write_text_atomic(&waiver_path, &crate::json::to_pretty_js(&doc))?;
    ui::out(&format!("waived: {}", waiver_path.display()));
    Ok(0)
}

fn cmd_file(file_arg: &str, new_domains: &[&str], state_dir: &Path) -> Result<i32, Error> {
    let path = PathBuf::from(file_arg);
    if !path.exists() {
        ui::err(&format!("swarm: no grades file at {file_arg}"));
        return Ok(1);
    }
    let raw = fs::read_to_string(&path)?;
    let batch: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(e) => {
            ui::err(&format!("swarm: {file_arg} is not valid JSON: {e}"));
            return Ok(1);
        }
    };
    let Some(raw_dir) = batch
        .get("resultsDir")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        ui::err(r#"swarm: grades file must be { "resultsDir": "<run dir>", "session": "<id>", "rows": [ … ] }"#);
        return Ok(1);
    };
    let Some(rows) = batch
        .get("rows")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    else {
        ui::err(r#"swarm: grades file must be { "resultsDir": "<run dir>", "session": "<id>", "rows": [ … ] }"#);
        return Ok(1);
    };
    let Some(session) = batch
        .get("session")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.starts_with('<'))
    else {
        ui::err(r#"swarm: fill in "session" with this session's id — every row records who graded it."#);
        return Ok(1);
    };
    let dir = if Path::new(raw_dir).is_absolute() {
        PathBuf::from(raw_dir)
    } else {
        path.parent().unwrap_or(Path::new(".")).to_path_buf()
    };

    let scores_file = scores_path(state_dir);
    let existing = read_rows(&scores_file);
    let mut allowed_domains: HashSet<String> = KNOWN_DOMAINS.iter().map(|s| (*s).to_string()).collect();
    for r in &existing {
        if let Some(d) = r.get("domain").and_then(Value::as_str) {
            allowed_domains.insert(d.to_string());
        }
    }
    for d in new_domains {
        allowed_domains.insert((*d).to_string());
    }

    let mut problems = Vec::new();
    let mut records = Vec::new();
    let ts = clock::ms_to_iso(clock::now_ms());
    let manifest = read_manifest(&dir);
    for (idx, r) in rows.iter().enumerate() {
        let leaf = r.get("leaf").and_then(Value::as_str).unwrap_or("");
        let Some(res) = read_result(&dir, leaf) else {
            problems.push(format!("row {idx} ({leaf}): no results/{leaf}.json in {}", dir.display()));
            continue;
        };
        let domain = r.get("domain").and_then(Value::as_str).unwrap_or("").trim();
        if domain.is_empty() || !allowed_domains.contains(domain) {
            problems.push(format!(
                "row {idx} ({leaf}): domain '{domain}' is not allowed (pass --new-domain {domain} to confirm)"
            ));
        }
        let outcome = r.get("outcome").and_then(Value::as_str).unwrap_or("");
        if !OUTCOMES.contains(&outcome) {
            problems.push(format!(
                "row {idx} ({leaf}): outcome '{outcome}' must be one of {}",
                OUTCOMES.join(", ")
            ));
        }
        let needs_grades = GRADED_OUTCOMES.contains(&outcome);
        if let Some(grades) = r.get("grades").and_then(Value::as_object) {
            for a in UNIVERSAL {
                let valid = grades
                    .get(*a)
                    .and_then(Value::as_f64)
                    .is_some_and(|v| v.is_finite() && v.fract() == 0.0 && (1.0..=10.0).contains(&v));
                if !valid {
                    problems.push(format!("row {idx} ({leaf}): grades.{a} must be an integer 1-10"));
                }
            }
        } else if needs_grades {
            problems.push(format!(
                "row {idx} ({leaf}): grades required when outcome is '{outcome}'"
            ));
        }
        let mut rec = Map::new();
        rec.insert("ts".to_string(), json!(ts));
        rec.insert("resultsDir".to_string(), json!(dir.to_string_lossy()));
        rec.insert("leaf".to_string(), json!(leaf));
        if let Some(p) = res.get("provider").and_then(Value::as_str) {
            rec.insert("provider".to_string(), json!(p));
        }
        let model = res
            .get("realModel")
            .or_else(|| res.get("model"))
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        rec.insert("model".to_string(), json!(model));
        rec.insert("domain".to_string(), json!(domain));
        if let Some(t) = r
            .get("task")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with('<'))
        {
            rec.insert("task".to_string(), json!(t));
        }
        let manifest_effort = manifest
            .as_ref()
            .and_then(|m| m.get("tasks"))
            .and_then(Value::as_array)
            .and_then(|tasks| {
                tasks
                    .iter()
                    .find(|t| t.get("id").and_then(Value::as_str) == Some(leaf))
            })
            .and_then(|t| t.get("effort"))
            .and_then(Value::as_str);
        if let Some(eff) = res
            .get("effort")
            .and_then(Value::as_str)
            .or(manifest_effort)
        {
            rec.insert("effort".to_string(), json!(eff));
        }
        if let Some(g) = r.get("grades") {
            rec.insert("grades".to_string(), g.clone());
        }
        rec.insert("outcome".to_string(), json!(outcome));
        if let Some(n) = r
            .get("note")
            .or_else(|| r.get("notes"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            rec.insert("note".to_string(), json!(n));
        }
        let date = clock::ms_to_iso(clock::now_ms())
            .split('T')
            .next()
            .unwrap_or("")
            .to_string();
        rec.insert(
            "assessedBy".to_string(),
            json!({ "session": session, "date": date }),
        );
        records.push(Value::Object(rec));
    }

    if !problems.is_empty() {
        ui::err(&format!(
            "swarm: refusing to append {} row(s) — {} validation problem(s):",
            rows.len(),
            problems.len()
        ));
        for p in &problems {
            ui::err(&format!("  - {p}"));
        }
        return Ok(1);
    }

    if let Some(parent) = scores_file.parent() {
        fs::create_dir_all(parent)?;
    }
    let lock_path = scores_file.with_extension("jsonl.lock");
    let _lock = fsx::acquire_file_lock(&lock_path, 5_000)?;
    let mut batch_buf = String::new();
    for rec in &records {
        batch_buf.push_str(&crate::json::to_string_js(rec));
        batch_buf.push('\n');
    }
    let mut f = OpenOptions::new().create(true).append(true).open(&scores_file)?;
    f.write_all(batch_buf.as_bytes())?;
    f.flush()?;
    ui::out(&format!(
        "{} row(s) appended to {}",
        records.len(),
        scores_file.display()
    ));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn init_blames_stale_leaves_when_none_are_gradeable() {
        let dir = crate::temp_dir::swarm_temp_dir("grade-stale-").unwrap();
        fs::create_dir_all(dir.join("results")).unwrap();
        let stale = json!({ "id": "a", "ok": true, "model": "m", "stale": true });
        fs::write(dir.join("results").join("a.json"), stale.to_string()).unwrap();
        let msg = no_gradeable_message(&dir);
        assert!(msg.contains("stale"), "a stale leaf is named as stale:\n{msg}");
        assert!(
            !msg.contains("agentless"),
            "a stale leaf is not an agentless node:\n{msg}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn init_still_blames_agentless_nodes_when_nothing_is_stale() {
        let dir = crate::temp_dir::swarm_temp_dir("grade-agentless-").unwrap();
        let msg = no_gradeable_message(&dir);
        assert!(msg.contains("agentless"), "got:\n{msg}");
        let _ = fs::remove_dir_all(&dir);
    }
}

/// Native `swarm grade --init <dir> | --file <path> | --waive <dir> --reason <why>`
/// (`scripts/cmd-grade.mjs`).
pub fn run(argv: &[OsString], _plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if let Some(dir) = get_flag("init", &rest) {
        return cmd_init(dir);
    }
    if let Some(file) = get_flag("file", &rest) {
        let new_domains = get_flags("new-domain", &rest);
        return cmd_file(file, &new_domains, state_dir);
    }
    if let Some(dir) = get_flag("waive", &rest) {
        return cmd_waive(dir, get_flag("reason", &rest));
    }
    crate::cli::usage::print_usage();
    Ok(1)
}
