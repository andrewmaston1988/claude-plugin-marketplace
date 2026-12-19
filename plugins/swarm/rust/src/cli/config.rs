use serde_json::{Map, Value};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::normalize_config_input;
use crate::error::Error;
use crate::fsx;
use crate::ui;

/// Native `swarm config init` (`scripts/swarm.mjs:320-325` + `src/config.mjs:initConfig`).
/// Idempotent: writes `config.json` from `config.default.json` when absent, or normalizes
/// legacy keys and reports any migration performed.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let sub = argv.get(1).and_then(|s| s.to_str());
    if sub != Some("init") {
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    let cfg_path = env::var_os("SWARM_CONFIG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("config.json"));
    let default_path = plugin_root.join("config.default.json");
    let defaults: Value = fs::read_to_string(&default_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| Value::Object(Map::new()));

    if !cfg_path.exists() {
        if let Some(parent) = cfg_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let body = crate::json::to_pretty_js(&defaults);
        fsx::write_text_atomic(&cfg_path, &body)?;
        ui::out(&format!("config: created {}", cfg_path.display()));
        return Ok(0);
    }

    let raw = fs::read_to_string(&cfg_path)?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| Error::with_code(format!("invalid JSON in {}: {e}", cfg_path.display()), 1))?;
    let normalized = normalize_config_input(&parsed).map_err(|e| Error::with_code(e, 1))?;
    let changed = normalized != parsed;
    if changed {
        let body = crate::json::to_pretty_js(&normalized);
        fsx::write_text_atomic(&cfg_path, &body)?;
        ui::out(&format!("config: migrated legacy keys in {}", cfg_path.display()));
    } else {
        ui::out(&format!("config: already up to date ({})", cfg_path.display()));
    }
    Ok(0)
}
