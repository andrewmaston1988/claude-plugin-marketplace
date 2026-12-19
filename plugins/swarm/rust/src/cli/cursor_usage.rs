use serde_json::json;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::clock;
use crate::config::load as load_config;
use crate::error::Error;
use crate::ui;
use crate::usage::cache::{USAGE_TTL_MS, cached_reading};

/// Native `swarm cursor-usage [--json] [--refresh]`.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let json_out = rest.iter().any(|a| a == "--json");
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let _cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let now = clock::now_ms();
    let Some(reading) = cached_reading("cursor", state_dir, USAGE_TTL_MS, now) else {
        if json_out {
            ui::out("null");
        } else {
            ui::out("cursor-usage: no cached Cursor usage reading yet.");
        }
        return Ok(0);
    };
    if json_out {
        ui::out(&serde_json::to_string_pretty(&reading).unwrap_or_else(|_| "{}".to_string()));
        return Ok(0);
    }
    let prov = reading
        .get("provenance")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("cache");
    ui::out(&format!("cursor ({prov}):"));
    if let Some(pct) = reading.get("percentUsed").and_then(serde_json::Value::as_f64) {
        ui::out(&format!("  usage: {pct:.0}%"));
    } else if let Some(msg) = reading.get("lastError").and_then(serde_json::Value::as_str) {
        ui::out(&format!("  {msg}"));
    } else {
        ui::out("  (no usage metrics recorded)");
    }
    Ok(0)
}
