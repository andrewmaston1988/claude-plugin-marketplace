use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::clock;
use crate::config::load as load_config;
use crate::contracts::identity_key;
use crate::cost::seat_cost_rows;
use crate::discovery::collapse_roster;
use crate::error::Error;
use crate::model_row::model_line;
use crate::providers::{enabled_provider_ids, provider_config};
use crate::roster::{model_roster, read_roster_file};
use crate::scores::aggregate::frontier;
use crate::scores::{read_rows, scores_path};
use crate::ui;
use crate::usage::read_cached_usage;
use crate::usage::render::notable_lines;

fn matches_pattern(name: &str, pattern: &str) -> bool {
    let lower_n = name.to_ascii_lowercase();
    let lower_p = pattern.to_ascii_lowercase();
    if let Some(prefix) = lower_p.strip_suffix('*') {
        lower_n.starts_with(prefix)
    } else if let Some(suffix) = lower_p.strip_prefix('*') {
        lower_n.ends_with(suffix)
    } else {
        lower_n == lower_p
    }
}

fn is_denied(cfg: &Value, provider: &str, model: &str) -> bool {
    let global = cfg
        .get("models")
        .and_then(|m| m.get("deny"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str);
    let prov = provider_config(cfg, provider)
        .get("deny")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str);
    global
        .chain(prov)
        .any(|pat| matches_pattern(model, pat) || matches_pattern(&format!("{provider}/{model}"), pat))
}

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
            let name = m.get("model").and_then(Value::as_str).unwrap_or("");
            enabled.contains(p) && !is_denied(&cfg, p, name)
        })
        .collect();
    let mut live_roster = collapse_roster(&enabled_rows, cloud_suffix);

    // Annotate cost multiplier and frontier status so cells match the legend.
    let costs = seat_cost_rows(&cfg, state_dir, &live_roster);
    let cost_by_key: HashMap<String, Value> = costs
        .iter()
        .map(|r| (identity_key(r), r.clone()))
        .collect();
    let score_rows = read_rows(&scores_path(state_dir));
    let fr = frontier(
        &score_rows,
        &costs,
        crate::cost::DEFAULT_COST_BANDS,
        now,
        state_dir,
        None,
    );
    let frontier_keys: HashSet<String> = fr
        .iter()
        .filter(|e| e.get("onFrontier").and_then(Value::as_bool) == Some(true))
        .map(identity_key)
        .collect();
    for m in &mut live_roster {
        let key = identity_key(m);
        if let Some(obj) = m.as_object_mut() {
            if let Some(c) = cost_by_key.get(&key)
                && let Some(mult) = c.get("mult").and_then(Value::as_f64)
            {
                obj.insert("costMult".to_string(), json!(mult));
            }
            if frontier_keys.contains(&key) {
                obj.insert("onFrontier".to_string(), json!(true));
            }
        }
    }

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
        let frontier_mark = if m.get("onFrontier").and_then(Value::as_bool) == Some(true) {
            " *"
        } else {
            ""
        };
        let cost_mark = m
            .get("costMult")
            .and_then(Value::as_f64)
            .map(|x| format!(" {x:.1}x"))
            .unwrap_or_default();
        ui::out(&format!("{}{frontier_mark}{cost_mark}{mark}", model_line(m)));
    }
    ui::out(
        "* on the quality/cost frontier · N.Nx = multiplier relative to the base or cheapest measured model within the same provider's cost domain (swarm cost) · — unmeasured, not free",
    );
    let hidden = live_roster.len().saturating_sub(shown.len());
    if hidden > 0 {
        ui::out(&format!(
            "{hidden} superseded hidden — swarm models --all shows them"
        ));
    }
    Ok(0)
}
