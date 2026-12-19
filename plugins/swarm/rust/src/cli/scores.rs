use flate2::read::GzDecoder;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use crate::clock;
use crate::error::Error;
use crate::fsx;
use crate::jsonl::parse_json_object_line;
use crate::results::anchor_path;
use crate::results::store::transcript_path;
use crate::runlog::read_roots;
use crate::scores::scores_path;
use crate::ui;

const CLAUDE_ALIASES: &[&str] = &["opus", "sonnet", "haiku"];

/// Stream a transcript line-by-line and require exactly one distinct non-alias
/// assistant model so multi-model transcripts are never misattributed and peak
/// memory stays bounded to a single line.
fn extract_real_model_from_reader<R: BufRead>(mut reader: R) -> Result<String, &'static str> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut line = String::new();
    loop {
        line.clear();
        let Ok(n) = reader.read_line(&mut line) else {
            return Err("transcript unreadable");
        };
        if n == 0 {
            break;
        }
        let Some(evt) = parse_json_object_line(&line) else {
            continue;
        };
        if let Some(m) = evt
            .get("message")
            .and_then(|msg| msg.get("model"))
            .or_else(|| evt.get("model"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && !CLAUDE_ALIASES.contains(s))
        {
            seen.insert(m.to_string());
            if seen.len() > 1 {
                return Err("transcript names multiple distinct models — ambiguous");
            }
        }
    }
    match seen.len() {
        0 => Err("transcript names no model"),
        1 => Ok(seen.into_iter().next().unwrap()),
        _ => Err("transcript names multiple distinct models — ambiguous"),
    }
}

fn resolve_run_dir(raw: &str, state_dir: &Path) -> Option<PathBuf> {
    let direct = PathBuf::from(raw);
    if direct.exists() {
        return Some(direct);
    }
    let tail = anchor_path(raw, state_dir)?;
    for root in read_roots(state_dir) {
        let candidate = root.join(&tail);
        if candidate.exists() {
            return Some(candidate);
        }
    }
    None
}

fn extract_real_model_for_leaf(run_dir: &Path, leaf: &str) -> Option<Result<String, &'static str>> {
    let plain = transcript_path(run_dir, leaf);
    if plain.exists() {
        let file = File::open(&plain).ok()?;
        return Some(extract_real_model_from_reader(BufReader::new(file)));
    }
    let mut gz_name = plain.as_os_str().to_os_string();
    gz_name.push(".gz");
    let gz = PathBuf::from(gz_name);
    if gz.exists() {
        let file = File::open(&gz).ok()?;
        return Some(extract_real_model_from_reader(BufReader::new(GzDecoder::new(file))));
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
    let store = scores_path(state_dir);
    if !store.exists() {
        ui::err(&format!(
            "swarm: no score store at {} — nothing to backfill.",
            store.display()
        ));
        return Ok(1);
    }

    // Serialize backfill with concurrent `swarm grade --file` writers.
    let _lock = if dry_run {
        None
    } else {
        Some(fsx::acquire_file_lock(
            &store.with_extension("jsonl.lock"),
            5_000,
        )?)
    };

    let before = fs::read_to_string(&store)?;
    let mut out_lines: Vec<String> = Vec::new();
    let mut mapping: BTreeMap<(String, String), usize> = BTreeMap::new();
    let mut dropped: Vec<(String, String, String, &'static str)> = Vec::new();
    let mut leaf_cache: HashMap<(String, String), Option<Result<String, &'static str>>> =
        HashMap::new();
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
        let key = (rdir.clone(), leaf.clone());
        let resolved = leaf_cache
            .entry(key)
            .or_insert_with(|| {
                resolve_run_dir(&rdir, state_dir)
                    .and_then(|d| extract_real_model_for_leaf(&d, &leaf))
            })
            .clone();
        match resolved {
            Some(Ok(real)) => {
                row["model"] = Value::String(real.clone());
                *mapping.entry((model, real)).or_default() += 1;
                changed += 1;
                out_lines.push(crate::json::to_string_js(&row));
            }
            Some(Err(reason)) => {
                dropped.push((model, leaf, rdir, reason));
            }
            None => {
                dropped.push((model, leaf, rdir, "transcript missing"));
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

    let bak = store.with_file_name(format!("model-scores.jsonl.bak-{}", clock::now_ms()));
    fs::copy(&store, &bak)?;
    let next_text = if out_lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", out_lines.join("\n"))
    };
    fsx::write_text_atomic(&store, &next_text)?;
    ui::out(&format!("backup: {}", bak.display()));
    ui::out(&format!("rewrote {}", store.display()));
    Ok(0)
}
