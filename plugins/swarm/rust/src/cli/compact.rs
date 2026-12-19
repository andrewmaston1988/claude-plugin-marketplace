use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::compact::{CompactOutcome, compact_file, format_bytes, transcript_files};
use crate::config::{heartbeat_ms, load as load_config};
use crate::error::Error;
use crate::paths;
use crate::runlog::run_liveness;
use crate::ui;

fn verb_for(before: u64, after: u64, dry_run: bool) -> &'static str {
    if after < before {
        if dry_run { "would shrink" } else { "shrank" }
    } else if after > before {
        if dry_run { "would grow" } else { "grew" }
    } else if dry_run {
        "would be unchanged"
    } else {
        "was unchanged"
    }
}

/// Native `swarm compact <dir> [--dry-run]`.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if let Some(unknown) = rest
        .iter()
        .find(|a| a.starts_with("--") && a.as_str() != "--dry-run")
    {
        ui::err(&format!("swarm: unknown option {unknown}"));
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    let Some(target) = rest.iter().find(|a| !a.starts_with("--")) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    let root = paths::clean_absolute(Path::new(target));
    if !root.exists() {
        ui::err(&format!("swarm: no such path: {}", root.display()));
        return Ok(1);
    }
    let dry_run = rest.iter().any(|a| a == "--dry-run");
    let files = transcript_files(&root);
    if files.is_empty() {
        ui::out(&format!("swarm: no transcripts under {}", root.display()));
        return Ok(0);
    }

    let cfg_override = std::env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));
    let hb_ms = heartbeat_ms(&cfg);

    let mut by_run: BTreeMap<PathBuf, Vec<PathBuf>> = BTreeMap::new();
    for file in files {
        let run_dir = file
            .parent()
            .and_then(Path::parent)
            .unwrap_or(&root)
            .to_path_buf();
        by_run.entry(run_dir).or_default().push(file);
    }

    let mut total_before: u64 = 0;
    let mut total_after: u64 = 0;
    let mut compacted: usize = 0;
    let mut skipped: usize = 0;
    let mut failed: usize = 0;

    for (run_dir, run_files) in by_run {
        let live = run_liveness(&run_dir, hb_ms);
        if live.finished_ms.is_none() && live.stopped_ms.is_none() && live.aborted_ms.is_none() {
            ui::err(&format!(
                "  {}: live — skipped, its leaf may still be writing",
                run_dir.display()
            ));
            skipped += run_files.len();
            continue;
        }
        let mut run_before: u64 = 0;
        let mut run_after: u64 = 0;
        for file in run_files {
            match compact_file(&file, dry_run) {
                CompactOutcome::Skipped { reason, failed: f } => {
                    ui::err(&format!("  {}: skipped — {reason}", file.display()));
                    skipped += 1;
                    if f {
                        failed += 1;
                    }
                }
                CompactOutcome::Compacted { changed: false, .. } => {
                    ui::err(&format!("  {}: nothing to strip", file.display()));
                }
                CompactOutcome::Compacted {
                    before,
                    after,
                    changed: true,
                } => {
                    run_before = run_before.saturating_add(before);
                    run_after = run_after.saturating_add(after);
                    compacted += 1;
                }
            }
        }
        if run_before == 0 && run_after == 0 {
            continue;
        }
        let suffix = if dry_run { " (dry run)" } else { "" };
        ui::out(&format!(
            "  {}: {} → {}{suffix}",
            run_dir.display(),
            format_bytes(run_before),
            format_bytes(run_after)
        ));
        total_before = total_before.saturating_add(run_before);
        total_after = total_after.saturating_add(run_after);
    }

    let skip_suffix = if skipped > 0 {
        format!(", {skipped} skipped")
    } else {
        String::new()
    };
    if compacted == 0 {
        ui::out(&format!("swarm compact: nothing to strip{skip_suffix}"));
    } else {
        ui::out(&format!(
            "swarm compact: {compacted} transcript(s) {} {} → {}{skip_suffix}",
            verb_for(total_before, total_after, dry_run),
            format_bytes(total_before),
            format_bytes(total_after)
        ));
    }

    Ok(if failed > 0 { 1 } else { 0 })
}
