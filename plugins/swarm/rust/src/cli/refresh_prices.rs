use regex::Regex;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::config::load as load_config;
use crate::error::Error;
use crate::fsx::{self, write_json_atomic};
use crate::http::client::HttpClient;
use crate::markers::now_ms;
use crate::providers::enabled_provider_ids;
use crate::ui;

const PRICING_SOURCES: &[(&str, &str)] = &[
    ("claude", "https://docs.anthropic.com/en/docs/about-claude/pricing"),
    ("codex", "https://openai.com/api/pricing/"),
];

fn parse_dollar_rates(html: &str) -> BTreeMap<String, Value> {
    let mut prices = BTreeMap::new();
    let Ok(re) = Regex::new(
        r"(?i)(claude-[a-z0-9.-]+|gpt-[a-z0-9.-]+)[^$]{0,120}\$([0-9]+(?:\.[0-9]+)?)[^$]{0,80}\$([0-9]+(?:\.[0-9]+)?)",
    ) else {
        return prices;
    };
    for cap in re.captures_iter(html) {
        let model = cap[1].to_ascii_lowercase();
        let (Ok(inp), Ok(out)) = (cap[2].parse::<f64>(), cap[3].parse::<f64>()) else {
            continue;
        };
        if inp.is_finite() && out.is_finite() && inp > 0.0 && out > 0.0 {
            prices
                .entry(model)
                .or_insert_with(|| json!({ "input": inp, "output": out }));
        }
    }
    prices
}

/// Native `swarm refresh-prices [--dry-run]`.
/// Fetches vendor pricing pages for enabled providers and updates `<state-dir>/rate-cards.json`.
/// Never stamps `refreshedAt` when fetching fails or parses zero prices.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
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
    let store_path = state_dir.join("rate-cards.json");

    if dry_run {
        ui::out(&format!(
            "refresh-prices: dry-run for {} enabled provider(s) ({}) — store {}",
            enabled.len(),
            enabled.join(", "),
            store_path.display()
        ));
        return Ok(0);
    }

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| Error::with_code(format!("refresh-prices runtime: {e}"), 1))?;
    let client = HttpClient::new();
    let mut updated = fsx::read_json(&store_path)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let mut fetched_any = false;
    let mut errors = Vec::new();

    for &(provider, url) in PRICING_SOURCES {
        if !enabled.iter().any(|p| p == provider) {
            continue;
        }
        match rt.block_on(client.get(url, &[], Duration::from_secs(15))) {
            Ok(resp) if resp.status == 200 => {
                let html = String::from_utf8_lossy(&resp.body);
                let parsed = parse_dollar_rates(&html);
                if parsed.is_empty() {
                    errors.push(format!("{provider}: no prices parsed from {url}"));
                } else {
                    updated.insert(
                        provider.to_string(),
                        json!({ "prices": parsed, "fetchedAt": now_ms(), "source": url }),
                    );
                    fetched_any = true;
                }
            }
            Ok(resp) => errors.push(format!("{provider}: HTTP {} from {url}", resp.status)),
            Err(e) => errors.push(format!("{provider}: fetch failed ({e})")),
        }
    }

    if !fetched_any {
        return Err(Error::with_code(
            format!(
                "refresh-prices: no rate cards updated ({})",
                if errors.is_empty() {
                    "no fetchable providers enabled".to_string()
                } else {
                    errors.join("; ")
                }
            ),
            1,
        ));
    }

    updated.insert("refreshedAt".into(), json!(now_ms()));
    write_json_atomic(&store_path, &Value::Object(updated))
        .map_err(|e| Error::with_code(format!("refresh-prices write failed: {e}"), 1))?;
    ui::out(&format!("refresh-prices: updated {}", store_path.display()));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run_cost::RateCard;

    #[test]
    fn parsed_rates_deserialize_into_rate_card() {
        let html = "<tr><td>claude-sonnet-5</td><td>$3.00 / MTok</td><td>$15.00 / MTok</td></tr>";
        let prices = parse_dollar_rates(html);
        assert!(prices.contains_key("claude-sonnet-5"));
        let card: RateCard = serde_json::from_value(json!({ "prices": prices })).unwrap();
        let p = card.prices.get("claude-sonnet-5").unwrap();
        assert_eq!(p.input, 3.0);
        assert_eq!(p.output, 15.0);
    }
}
