use serde_json::json;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::clock;
use crate::config::load as load_config;
use crate::error::Error;
use crate::ui;
use crate::usage::read_cached_usage;

/// Native `swarm quota [--json] [--refresh]` (Claude-focused cached quota view).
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
    let snaps: Vec<_> = read_cached_usage(&cfg, state_dir, Some(now))
        .into_iter()
        .filter(|s| s.provider == "claude")
        .collect();
    if snaps.is_empty() && !json_out {
        ui::out("quota: no cached Claude quota reading yet.");
        return Ok(0);
    }
    crate::cli::usage_report::print_snapshots(&snaps, now, json_out);
    Ok(0)
}
