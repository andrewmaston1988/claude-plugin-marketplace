use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::clock;
use crate::config::load as load_config;
use crate::contracts::identity_key;
use crate::discovery::collapse_roster;
use crate::error::Error;
use crate::model_row::model_line;
use crate::providers::{enabled_provider_ids, provider_config};
use crate::roster::{model_roster, read_roster_file};
use crate::ui;
use crate::usage::read_cached_usage;
use crate::usage::render::notable_lines;

/// Native `swarm models [--all]` (`scripts/swarm.mjs:96-175`).
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let show_all = rest.iter().any(|a| a == "--all");
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .map_err(|e| Error::with_code(e, 1))?;
    let env_map: HashMap<String, String> = env::vars().collect();

    let now = clock::now_ms();
    let snaps = read_cached_usage(&cfg, state_dir, Some(now));
    for line in notable_lines(&snaps, now) {
        ui::out(&line);
    }

    let read = model_roster(state_dir, &cfg, &env_map, None);
    for (prov, msg) in &read.errors {
        ui::out(&format!("roster: {prov} — {msg}"));
    }
    let _ = read_roster_file(state_dir);

    let cloud_suffix = provider_config(&cfg, "ollama")
        .get("cloudSuffix")
        .and_then(Value::as_str)
        .unwrap_or(":cloud");
    let enabled: HashSet<String> = enabled_provider_ids(&cfg).into_iter().collect();
    let enabled_rows: Vec<Value> = read
        .models
        .into_iter()
        .filter(|m| {
            let p = m.get("provider").and_then(Value::as_str).unwrap_or("ollama");
            enabled.contains(p)
        })
        .collect();
    let live_roster = collapse_roster(&enabled_rows, cloud_suffix);
    let visible_keys: HashSet<String> = live_roster
        .iter()
        .filter(|m| m.get("supersededBy").is_none())
        .map(identity_key)
        .collect();
    let shown: Vec<&Value> = if show_all {
        live_roster.iter().collect()
    } else {
        live_roster
            .iter()
            .filter(|m| visible_keys.contains(&identity_key(m)))
            .collect()
    };

    if shown.is_empty() {
        ui::out(
            "no launchable models — run /swarm:swarm setup to enable a provider and set allowedRoots",
        );
    }
    for m in &shown {
        let key = identity_key(m);
        let mark = if show_all
            && !visible_keys.contains(&key)
            && let Some(sup) = m.get("supersededBy").and_then(Value::as_str)
        {
            format!(" [superseded by {sup}]")
        } else {
            String::new()
        };
        ui::out(&format!("{}{mark}", model_line(m)));
    }
    ui::out(
        "* on the quality/cost frontier · N.Nx = multiplier relative to the base or cheapest measured model within the same provider's cost domain (swarm cost) · — unmeasured, not free",
    );
    let hidden = live_roster.len().saturating_sub(shown.len());
    if hidden > 0 {
        ui::out(&format!("{hidden} superseded hidden — swarm models --all shows them"));
    }
    Ok(0)
}
