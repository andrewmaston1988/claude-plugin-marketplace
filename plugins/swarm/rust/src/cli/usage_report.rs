use serde_json::json;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::clock;
use crate::config::load as load_config;
use crate::error::Error;
use crate::ui;
use crate::usage::render::{notable_lines, provenance_banner};
use crate::usage::{UsageSnapshot, read_cached_usage};

fn snapshot_to_json(s: &UsageSnapshot) -> serde_json::Value {
    let limits: Vec<_> = s
        .limits
        .iter()
        .map(|l| {
            json!({
                "kind": l.kind,
                "percent": l.percent,
                "resetsAt": l.resets_at,
                "scope": l.scope,
                "window": l.window,
            })
        })
        .collect();
    json!({
        "provider": s.provider,
        "state": s.state,
        "provenance": s.provenance,
        "reason": s.reason,
        "retryAfter": s.retry_after,
        "fetchedAt": s.fetched_at,
        "lastSeen": s.last_seen,
        "limits": limits,
    })
}

pub fn print_snapshots(snaps: &[UsageSnapshot], now: i64, json_out: bool) {
    if json_out {
        let arr: Vec<_> = snaps.iter().map(snapshot_to_json).collect();
        ui::out(&serde_json::to_string_pretty(&arr).unwrap_or_else(|_| "[]".to_string()));
        return;
    }
    let notable = notable_lines(snaps, now);
    for line in &notable {
        ui::out(line);
    }
    for snap in snaps {
        for line in provenance_banner(snap, now) {
            ui::out(&line);
        }
        if snap.limits.is_empty() && snap.provenance == "none" {
            continue;
        }
        let header = format!(
            "{} ({}):",
            snap.provider,
            if snap.provenance.is_empty() {
                "cache"
            } else {
                &snap.provenance
            }
        );
        ui::out(&header);
        for lim in &snap.limits {
            let pct = format!("{:.0}%", lim.percent);
            let reset = lim
                .resets_at
                .as_deref()
                .and_then(|iso| crate::usage::render::format_reset_time(Some(iso)))
                .map(|r| format!(" (resets {r})"))
                .unwrap_or_default();
            ui::out(&format!("  {}: {pct}{reset}", lim.kind));
        }
    }
}

/// Native `swarm usage [--json] [--refresh]`.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let json_out = rest.iter().any(|a| a == "--json");
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let now = clock::now_ms();
    let snaps = read_cached_usage(&cfg, state_dir, Some(now));
    if snaps.is_empty() && !json_out {
        ui::out("usage: no cached usage snapshots yet.");
        return Ok(0);
    }
    print_snapshots(&snaps, now, json_out);
    Ok(0)
}
