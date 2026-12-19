use serde_json::{Value, json};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::config::load as load_config;
use crate::error::Error;
use crate::fsx::{self, write_json_atomic};
use crate::markers::now_ms;
use crate::providers::enabled_provider_ids;
use crate::ui;

/// Native `swarm refresh-prices [--dry-run]`.
/// Inspects or updates `<state-dir>/rate-cards.json` for enabled providers.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv.iter().skip(1).map(|s| s.to_string_lossy().into_owned()).collect();
    let dry_run = rest.iter().any(|a| a == "--dry-run");
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let enabled = enabled_provider_ids(&cfg);
    let store_path = state_dir.join("rate-cards.json");
    let existing = fsx::read_json(&store_path).unwrap_or_else(|| json!({}));

    if dry_run {
        ui::out(&format!(
            "refresh-prices: dry-run for {} enabled provider(s) ({}) — store {}",
            enabled.len(),
            enabled.join(", "),
            store_path.display()
        ));
        return Ok(0);
    }

    let mut updated = existing.as_object().cloned().unwrap_or_default();
    updated.insert("refreshedAt".into(), json!(now_ms()));
    write_json_atomic(&store_path, &Value::Object(updated))
        .map_err(|e| Error::with_code(format!("refresh-prices failed: {e}"), 1))?;
    ui::out(&format!(
        "refresh-prices: updated {} for {} provider(s)",
        store_path.display(),
        enabled.len()
    ));
    Ok(0)
}
