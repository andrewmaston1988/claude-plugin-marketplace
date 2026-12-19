use serde_json::Value;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs;
use std::path::Path;

use crate::clock;
use crate::error::Error;
use crate::fsx;
use crate::jsonl::parse_json_object_line;
use crate::results::store::transcript_path;
use crate::ui;

const CLAUDE_ALIASES: &[&str] = &["opus", "sonnet", "haiku"];

fn extract_real_model_from_transcript(text: &str) -> Option<String> {
    for line in text.lines() {
        let Some(evt) = parse_json_object_line(line) else {
            continue;
        };
        if let Some(m) = evt
            .get("model")
            .or_else(|| evt.get("message").and_then(|m| m.get("model")))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !CLAUDE_ALIASES.contains(s))
        {
            return Some(m.to_string());
        }
    }
    None
}

/// Native `swarm scores backfill-realmodel [--dry-run] [--allow-drops]` (`scripts/cmd-scores.mjs`).
pub fn run(argv: &[OsString], _plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if rest.first().map(String::as_str) != Some("backfill-realmodel") {
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    let dry_run = rest.iter().any(|a| a == "--dry-run");
    let allow_drops = rest.iter().any(|a| a == "--allow-drops");
    let scores_path = state_dir.join("model-scores.jsonl");
    if !scores_path.exists() {
        ui::err(&format!(
            "swarm: no score store at {} — nothing to backfill.",
            scores_path.display()
        ));
        return Ok(1);
    }

    let before = fs::read_to_string(&scores_path)?;
    let mut out_lines: Vec<String> = Vec::new();
    let mut mapping: BTreeMap<(String, String), usize> = BTreeMap::new();
    let mut dropped: Vec<(String, String, String, &'static str)> = Vec::new();
    let mut changed = 0usize;

    for raw in before.lines() {
        if raw.trim().is_empty() {
            continue;
        }
        let Some(mut row) = parse_json_object_line(raw) else {
            out_lines.push(raw.to_string());
            continue;
        };
        let model = row
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !CLAUDE_ALIASES.contains(&model.as_str()) {
            out_lines.push(raw.to_string());
            continue;
        }
        let rdir = row
            .get("resultsDir")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let leaf = row
            .get("leaf")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let tpath = transcript_path(Path::new(&rdir), &leaf);
        match fs::read_to_string(&tpath)
            .ok()
            .and_then(|t| extract_real_model_from_transcript(&t))
        {
            Some(real) => {
                row["model"] = Value::String(real.clone());
                *mapping.entry((model, real)).or_default() += 1;
                changed += 1;
                out_lines.push(crate::json::to_string_js(&row));
            }
            None => {
                dropped.push((model, leaf, rdir, "transcript missing or names no model"));
            }
        }
    }

    for ((alias, model), n) in &mapping {
        ui::out(&format!("{alias} -> {model} ({n})"));
    }
    for (alias, leaf, rdir, reason) in &dropped {
        ui::out(&format!("dropped: {alias} {leaf} @ {rdir} — {reason}"));
    }
    ui::out(&format!(
        "{changed} row(s) resolved, {} dropped{}",
        dropped.len(),
        if dry_run { " — dry run, nothing written" } else { "" }
    ));

    if dry_run {
        return Ok(0);
    }
    if !dropped.is_empty() && !allow_drops {
        ui::err(&format!(
            "swarm: refusing to write — {} row(s) would be dropped; the store is unchanged.",
            dropped.len()
        ));
        ui::err("re-run with --allow-drops to write the reduced store (a backup is taken first).");
        return Ok(1);
    }
    if changed == 0 && dropped.is_empty() {
        ui::out("nothing to backfill — no alias-named rows in the store.");
        return Ok(0);
    }

    let bak = scores_path.with_file_name(format!("model-scores.jsonl.bak-{}", clock::now_ms()));
    fs::copy(&scores_path, &bak)?;
    let next_text = if out_lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", out_lines.join("\n"))
    };
    fsx::write_text_atomic(&scores_path, &next_text)?;
    ui::out(&format!("backup: {}", bak.display()));
    ui::out(&format!("rewrote {}", scores_path.display()));
    Ok(0)
}
