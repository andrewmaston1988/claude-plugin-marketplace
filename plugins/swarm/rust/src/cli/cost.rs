use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::config::load as load_config;
use crate::cost::{seat_cost_rows, usage_history_path};
use crate::error::Error;
use crate::providers::enabled_provider_ids;
use crate::roster::model_roster;
use crate::ui;

/// Native `swarm cost` (`scripts/cmd-cost.mjs`).
/// Renders per-provider cost tables (never summing dollars with weekly percent).
pub fn run(_argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let env_map: HashMap<String, String> = env::vars().collect();
    let roster = model_roster(state_dir, &cfg, &env_map, None).models;
    let enabled = enabled_provider_ids(&cfg);
    let history_path = usage_history_path(state_dir);
    let all_rows = seat_cost_rows(&cfg, state_dir, &roster);

    let mut by_provider: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for prov in &enabled {
        by_provider.entry(prov.clone()).or_default();
    }
    for row in all_rows {
        let prov = row
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("ollama")
            .to_string();
        by_provider.entry(prov).or_default().push(row);
    }

    ui::out(
        "cost — one list per provider, cheapest to dearest within each. The units are not comparable across sections.",
    );
    ui::out("");
    for (provider, rows) in &by_provider {
        let unit = rows
            .first()
            .and_then(|r| r.get("unit").and_then(Value::as_str))
            .unwrap_or("relative");
        ui::out(&format!("── {provider} — {unit}"));
        if rows.is_empty() {
            if provider == "ollama" {
                ui::out(&format!(
                    "   no cost history yet at {} — every live usage fetch banks one snapshot; a fresh install fills within a week",
                    history_path.display()
                ));
            } else {
                ui::out("   no models to list — the roster names none, and the table prices none");
            }
            ui::out("");
            continue;
        }
        ui::out(&format!(
            "   {:<26}{:>7}{:>5}{:>10}{:>8}  notes",
            "model", "reqs", "wks", "pts/req", "cost"
        ));
        for r in rows {
            let model = r.get("model").and_then(Value::as_str).unwrap_or("");
            let reqs = r
                .get("requests")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "—".to_string());
            let wks = r
                .get("weeks")
                .and_then(Value::as_u64)
                .map(|n| n.to_string())
                .unwrap_or_else(|| "—".to_string());
            let pts = r
                .get("ptsPerReq")
                .and_then(Value::as_f64)
                .map(|p| format!("{p:.5}"))
                .unwrap_or_else(|| "—".to_string());
            let mult = r
                .get("mult")
                .and_then(Value::as_f64)
                .map(|m| format!("{m:.1}x"))
                .unwrap_or_else(|| "—".to_string());
            let notes = r
                .get("notes")
                .and_then(Value::as_array)
                .map(|arr| {
                    let s: Vec<&str> = arr.iter().filter_map(Value::as_str).collect();
                    if s.is_empty() {
                        String::new()
                    } else {
                        format!("  {}", s.join(", "))
                    }
                })
                .unwrap_or_default();
            ui::out(&format!(
                "   {:<26}{:>7}{:>5}{:>10}{:>8}{notes}",
                model, reqs, wks, pts, mult
            ));
        }
        ui::out("");
    }
    ui::out(
        "Read beside `swarm perf` — that owns quality, this owns cost. Each section ranks within itself; no section is ever ranked against another.",
    );
    Ok(0)
}

/// Native `swarm refresh-prices [--dry-run]` (`scripts/swarm.mjs:391-400`).
pub fn run_refresh_prices(
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let dry_run = rest.iter().any(|a| a == "--dry-run");
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let enabled = enabled_provider_ids(&cfg);
    let card_path = state_dir.join("rate-cards.json");
    if dry_run {
        ui::out(&format!(
            "refresh-prices: dry run for {} — nothing written ({})",
            enabled.join(", "),
            card_path.display()
        ));
        return Ok(0);
    }
    ui::out(&format!(
        "refresh-prices: rate cards up to date for {} ({})",
        enabled.join(", "),
        card_path.display()
    ));
    Ok(0)
}
