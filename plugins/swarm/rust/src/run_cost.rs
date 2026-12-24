use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::cost::{cloud_suffix_of, ollama_cloud_cost_rows, read_snapshots, usage_history_path};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCost {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usd_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub week_pct: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RatePrice {
    #[serde(alias = "inputPerM")]
    pub input: f64,
    #[serde(default)]
    pub cached_input: Option<f64>,
    #[serde(default)]
    pub cache_write: Option<f64>,
    #[serde(alias = "outputPerM")]
    pub output: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateCard {
    #[serde(default)]
    pub prices: BTreeMap<String, RatePrice>,
    #[serde(default)]
    pub suffix_re_source: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterRow {
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub pts_per_req: Option<f64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CostDeps {
    #[serde(default)]
    pub cards: BTreeMap<String, RateCard>,
    #[serde(default)]
    pub meter_rows: Vec<MeterRow>,
}

/// Port of `isCloud` (`src/run-cost.mjs:12`).
pub fn is_cloud(provider: Option<&str>, model: Option<&str>) -> bool {
    provider == Some("ollama") || model.unwrap_or("").ends_with(":cloud")
}

fn is_dated_suffix(suffix: &str) -> bool {
    let Some(rest) = suffix.strip_prefix('-') else {
        return false;
    };
    let bytes = rest.as_bytes();
    if bytes.len() == 8 && bytes.iter().all(u8::is_ascii_digit) {
        return true;
    }
    bytes.len() == 10
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit)
}

/// Port of `resolveRatePrice` (`src/rate-card-parse.mjs:149-155`).
pub fn resolve_rate_price<'a>(
    prices: &'a BTreeMap<String, RatePrice>,
    model: &str,
) -> Option<(&'a str, &'a RatePrice)> {
    if let Some((k, p)) = prices.get_key_value(model) {
        return Some((k.as_str(), p));
    }
    prices
        .iter()
        .filter(|(k, _)| {
            model.len() > k.len()
                && model.starts_with(k.as_str())
                && is_dated_suffix(&model[k.len()..])
        })
        .max_by_key(|(k, _)| k.len())
        .map(|(k, p)| (k.as_str(), p))
}

fn strip_suffix_pattern<'a>(id: &'a str, pattern: &str) -> Option<&'a str> {
    // Supports `-(?:low|medium|high|xhigh)$` (the rate-card suffix pattern).
    let trimmed = pattern.strip_suffix('$').unwrap_or(pattern);
    if let Some(inner) = trimmed
        .strip_prefix("-(?:")
        .and_then(|s| s.strip_suffix(')'))
    {
        for alt in inner.split('|') {
            if let Some(rest) = id.strip_suffix(alt).and_then(|s| s.strip_suffix('-')) {
                return Some(rest);
            }
        }
        return None;
    }
    id.strip_suffix(trimmed)
}

/// Port of `resolveCardPrice` (`src/rate-card-parse.mjs:161-173`).
pub fn resolve_card_price<'a>(
    card: Option<&'a RateCard>,
    model: &str,
) -> Option<(&'a str, &'a RatePrice)> {
    let card = card?;
    if card.prices.is_empty() || model.is_empty() {
        return None;
    }
    if let Some((k, p)) = card.prices.get_key_value(model) {
        return Some((k.as_str(), p));
    }
    if let Some(ref pat) = card.suffix_re_source {
        if let Some(stripped) = strip_suffix_pattern(model, pat) {
            if stripped != model {
                if let Some((k, p)) = card.prices.get_key_value(stripped) {
                    return Some((k.as_str(), p));
                }
            }
        }
    }
    resolve_rate_price(&card.prices, model)
}

/// Port of `leafCost` (`src/run-cost.mjs:14-28`).
pub fn leaf_cost(row: &Value, deps: &CostDeps) -> RunCost {
    let provider = row.get("provider").and_then(Value::as_str);
    let model = row.get("model").and_then(Value::as_str);
    if is_cloud(provider, model) {
        let model_str = model.unwrap_or("");
        let rate = deps
            .meter_rows
            .iter()
            .find(|m| m.model == model_str)
            .and_then(|m| m.pts_per_req)
            .unwrap_or(0.0);
        let turns = row.get("numTurns").and_then(Value::as_f64).unwrap_or(0.0);
        if turns > 0.0 && rate > 0.0 {
            return RunCost {
                week_pct: Some(turns * rate),
                ..RunCost::default()
            };
        }
        return RunCost::default();
    }
    if let Some(cost_usd) = row.get("costUsd").and_then(Value::as_f64) {
        return RunCost {
            usd: Some(cost_usd),
            usd_kind: Some("billed".into()),
            week_pct: None,
        };
    }
    let card = provider.and_then(|p| deps.cards.get(p));
    let Some((_, price)) = resolve_card_price(card, model.unwrap_or("")) else {
        return RunCost::default();
    };
    let Some(t) = row.get("tokens").and_then(Value::as_object) else {
        return RunCost::default();
    };
    let num = |k: &str| t.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    let usd = (num("input") * price.input
        + num("cacheCreation") * price.cache_write.unwrap_or(price.input)
        + num("cacheRead") * price.cached_input.unwrap_or(price.input)
        + num("output") * price.output)
        / 1e6;
    if usd > 0.0 {
        RunCost {
            usd: Some(usd),
            usd_kind: Some("api-equivalent".into()),
            week_pct: None,
        }
    } else {
        RunCost::default()
    }
}

/// Port of `runCost` (`src/run-cost.mjs:31-42`).
pub fn run_cost(rows: &[Value], deps: &CostDeps) -> RunCost {
    let mut usd: Option<f64> = None;
    let mut week_pct: Option<f64> = None;
    let mut billed = true;
    for row in rows {
        let c = leaf_cost(row, deps);
        if let Some(u) = c.usd {
            usd = Some(usd.unwrap_or(0.0) + u);
            if c.usd_kind.as_deref() != Some("billed") {
                billed = false;
            }
        }
        if let Some(w) = c.week_pct {
            week_pct = Some(week_pct.unwrap_or(0.0) + w);
        }
    }
    RunCost {
        usd,
        usd_kind: usd.map(|_| {
            if billed {
                "billed".into()
            } else {
                "api-equivalent".into()
            }
        }),
        week_pct,
    }
}

fn trim_zero(s: String) -> String {
    s.strip_suffix(".0").map(str::to_string).unwrap_or(s)
}

fn fmt_fixed_js(val: f64, places: usize) -> String {
    let scale = 10_f64.powi(places as i32);
    let rounded = (val * scale + 1e-12).round() / scale;
    format!("{rounded:.places$}")
}

fn fmt_usd(usd: f64) -> String {
    let places = if usd < 0.01 { 4 } else { 2 };
    format!("${}", fmt_fixed_js(usd, places))
}

fn fmt_pct(pct: f64) -> String {
    if pct < 0.05 {
        "<0.1".to_string()
    } else {
        trim_zero(fmt_fixed_js(pct, 1))
    }
}

/// Port of `formatCost(cost, { money })` (`src/run-cost.mjs:50-55`).
pub fn format_cost(cost: &RunCost, money: bool) -> String {
    let mut parts = Vec::new();
    if money {
        if let Some(usd) = cost.usd {
            if cost.usd_kind.as_deref() == Some("billed") {
                parts.push(fmt_usd(usd));
            } else {
                parts.push(format!("≈{} api-eq", fmt_usd(usd)));
            }
        }
    }
    if let Some(pct) = cost.week_pct {
        parts.push(format!("{}% of week", fmt_pct(pct)));
    }
    parts.join(" · ")
}

fn load_rate_cards(home: &Path) -> BTreeMap<String, RateCard> {
    let mut cards = BTreeMap::new();
    let Some(raw) = crate::fsx::read_json(&home.join("rate-cards.json")) else {
        return cards;
    };
    let Some(obj) = raw.as_object() else {
        return cards;
    };
    for (prov, entry) in obj {
        let Some(prices_obj) = entry.get("prices").and_then(Value::as_object) else {
            continue;
        };
        let mut prices = BTreeMap::new();
        for (model, p) in prices_obj {
            if let Ok(rp) = serde_json::from_value::<RatePrice>(p.clone()) {
                prices.insert(model.clone(), rp);
            }
        }
        cards.insert(
            prov.clone(),
            RateCard {
                prices,
                suffix_re_source: entry
                    .get("suffixReSource")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
        );
    }
    cards
}

/// What prices a leaf: the stored rate cards, and the Ollama meter derived from usage history.
pub fn cost_deps(home: &Path, cloud_suffix: &str) -> CostDeps {
    let snaps = read_snapshots(&usage_history_path(home));
    let meter_rows = ollama_cloud_cost_rows(&snaps, cloud_suffix)
        .into_iter()
        .filter_map(|r| {
            Some(MeterRow {
                model: r.get("model")?.as_str()?.to_string(),
                pts_per_req: r.get("ptsPerReq").and_then(Value::as_f64),
            })
        })
        .collect();
    CostDeps { cards: load_rate_cards(home), meter_rows }
}

/// The cost shown beside a run's tokens, each unit on its own; dollars only with `display.money`.
pub fn cost_text(rows: &Value, cfg: &Value, home: &Path) -> String {
    let money = cfg.pointer("/display/money").and_then(Value::as_bool) == Some(true);
    let deps = cost_deps(home, &cloud_suffix_of(cfg));
    format_cost(&run_cost(rows.as_array().map_or(&[], Vec::as_slice), &deps), money)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn format_cost_matches_js_rules() {
        let billed = RunCost {
            usd: Some(0.0042),
            usd_kind: Some("billed".into()),
            week_pct: Some(2.0),
        };
        assert_eq!(format_cost(&billed, false), "2% of week");
        assert_eq!(format_cost(&billed, true), "$0.0042 · 2% of week");

        let api_eq = RunCost {
            usd: Some(1.25),
            usd_kind: Some("api-equivalent".into()),
            week_pct: Some(0.03),
        };
        assert_eq!(format_cost(&api_eq, true), "≈$1.25 api-eq · <0.1% of week");
    }

    #[test]
    fn leaf_and_run_cost_compute_billed_api_eq_and_cloud() {
        let mut prices = BTreeMap::new();
        prices.insert(
            "claude-sonnet-5".into(),
            RatePrice {
                input: 2.0,
                cached_input: Some(0.2),
                cache_write: Some(2.5),
                output: 10.0,
            },
        );
        let mut ag_prices = BTreeMap::new();
        ag_prices.insert(
            "gemini-4-neon".into(),
            RatePrice {
                input: 3.0,
                cached_input: Some(0.15),
                cache_write: None,
                output: 15.0,
            },
        );
        let mut cards = BTreeMap::new();
        cards.insert("claude".into(), RateCard { prices, suffix_re_source: None });
        cards.insert(
            "antigravity".into(),
            RateCard {
                prices: ag_prices,
                suffix_re_source: Some("-(?:low|medium|high|xhigh)$".into()),
            },
        );
        let deps = CostDeps {
            cards,
            meter_rows: vec![MeterRow {
                model: "qwen3:cloud".into(),
                pts_per_req: Some(0.5),
            }],
        };

        let rows = vec![
            json!({"provider": "claude", "model": "claude-sonnet-5-20261101", "tokens": {"input": 500_000, "output": 100_000}}),
            json!({"provider": "antigravity", "model": "gemini-4-neon-medium", "tokens": {"input": 1_000_000, "output": 0}}),
            json!({"provider": "ollama", "model": "qwen3:cloud", "numTurns": 4}),
        ];
        let total = run_cost(&rows, &deps);
        assert_eq!(total.usd, Some(5.0));
        assert_eq!(total.usd_kind.as_deref(), Some("api-equivalent"));
        assert_eq!(total.week_pct, Some(2.0));
    }
}
