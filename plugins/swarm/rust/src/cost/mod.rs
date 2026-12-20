use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::contracts::identity_key;
use crate::jsonl::for_each_json_line;
use crate::providers::{enabled_provider_ids, provider_config};
use crate::run_cost::{RateCard, resolve_card_price};

pub const THIN_REQUESTS: u64 = 200;
pub const DEFAULT_COST_BANDS: [f64; 2] = [2.0, 5.0];
pub const DEFAULT_VALUE_MARGIN: f64 = 0.5;
pub const METER_POINTS_UNIT: &str = "meter-points";
pub const MAX_COINS: u64 = 5;

pub fn usage_history_path(home: &Path) -> PathBuf {
    home.join("usage-history.jsonl")
}

pub fn read_snapshots(path: &Path) -> Vec<Value> {
    let mut out = Vec::new();
    let _ = for_each_json_line(path, |v| {
        out.push(v);
    });
    out
}

/// Port of `band` (`src/cost.mjs:330-335`): 1 cheap, 2 mid, 3 expensive.
pub fn band(mult: Option<f64>, bands: [f64; 2]) -> Option<usize> {
    let m = mult.filter(|v| v.is_finite())?;
    if m < bands[0] {
        Some(1)
    } else if m <= bands[1] {
        Some(2)
    } else {
        Some(3)
    }
}

/// Port of `coins` (`src/cost.mjs:342-347`).
pub fn coins(mult: Option<f64>, lo: f64, hi: f64) -> Option<u64> {
    let m = mult.filter(|v| v.is_finite() && *v > 0.0)?;
    if hi <= lo {
        return Some(1);
    }
    let t = ((m / lo).ln() / (hi / lo).ln()).clamp(0.0, 1.0);
    Some(1 + (t * (MAX_COINS - 1) as f64).round() as u64)
}

pub fn resolve_bands(val: Option<&Value>, fallback: [f64; 2]) -> [f64; 2] {
    let Some(arr) = val.and_then(Value::as_array) else {
        return fallback;
    };
    if arr.len() == 2 {
        if let (Some(a), Some(b)) = (arr[0].as_f64(), arr[1].as_f64()) {
            if a.is_finite() && a > 0.0 && b.is_finite() && b > 0.0 {
                return [a, b];
            }
        }
    }
    fallback
}

pub fn resolve_value_margin(val: Option<&Value>, fallback: f64) -> f64 {
    val.and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(fallback)
}

pub fn cloud_suffix_of(cfg: &Value) -> String {
    provider_config(cfg, "ollama")
        .get("cloudSuffix")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(":cloud")
        .to_string()
}

pub struct CostSettings {
    pub bands: [f64; 2],
    pub value_margin: f64,
    pub cloud_suffix: String,
}

pub fn cost_settings(cfg: &Value) -> CostSettings {
    let ollama = provider_config(cfg, "ollama");
    let cloud_ollama = ollama.get("cloud").and_then(|c| c.get("ollama"));
    CostSettings {
        bands: resolve_bands(
            cloud_ollama.and_then(|o| o.get("costBands")),
            DEFAULT_COST_BANDS,
        ),
        value_margin: resolve_value_margin(
            cloud_ollama.and_then(|o| o.get("valueMargin")),
            DEFAULT_VALUE_MARGIN,
        ),
        cloud_suffix: cloud_suffix_of(cfg),
    }
}

fn meter_segments(snap: &Value) -> &[Value] {
    snap.get("weeklyModels")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// Port of `splitWeeks` (`src/cost.mjs:164-189`).
pub fn split_weeks(snaps: &[Value]) -> Vec<Vec<Value>> {
    if snaps.is_empty() {
        return Vec::new();
    }
    let reqs_of = |s: &Value| -> HashMap<String, u64> {
        let mut m = HashMap::new();
        for seg in meter_segments(s) {
            let key = identity_key(seg);
            let reqs = seg.get("requests").and_then(Value::as_u64).unwrap_or(0);
            m.insert(key, reqs);
        }
        m
    };
    let mut weeks = Vec::new();
    let mut cur = vec![snaps[0].clone()];
    for i in 1..snaps.len() {
        let before = reqs_of(&snaps[i - 1]);
        let after = reqs_of(&snaps[i]);
        let mut reset = false;
        for (k, &n) in &after {
            if before.get(k).is_some_and(|&prev| n < prev) {
                reset = true;
                break;
            }
        }
        if !reset && before.keys().any(|k| !after.contains_key(k)) {
            reset = true;
        }
        if reset {
            weeks.push(cur);
            cur = Vec::new();
        }
        cur.push(snaps[i].clone());
    }
    weeks.push(cur);
    weeks
}

fn derive_cloud_name(model: &str, suffix: &str) -> String {
    if suffix.is_empty() || model.ends_with(suffix) || model.contains(':') {
        model.to_string()
    } else {
        format!("{model}{suffix}")
    }
}

/// Port of `ollamaCloudCostRows` (`src/cost.mjs:274-291`).
pub fn ollama_cloud_cost_rows(snaps: &[Value], cloud_suffix: &str) -> Vec<Value> {
    struct Acc {
        model: String,
        domain: String,
        rows: Vec<(u64, Option<f64>)>,
    }
    let mut accs: HashMap<String, Acc> = HashMap::new();
    for wk in split_weeks(snaps) {
        let Some(last) = wk.last() else { continue };
        let pct = last
            .get("weeklyPctUsed")
            .and_then(Value::as_f64)
            .unwrap_or(0.0);
        for seg in meter_segments(last) {
            let prov = seg
                .get("provider")
                .or_else(|| last.get("provider"))
                .and_then(Value::as_str);
            if prov.is_some_and(|p| p != "ollama") {
                continue;
            }
            let reqs = seg.get("requests").and_then(Value::as_u64).unwrap_or(0);
            if reqs == 0 {
                continue;
            }
            let Some(raw_model) = seg.get("model").and_then(Value::as_str) else {
                continue;
            };
            let model = derive_cloud_name(raw_model, cloud_suffix);
            let share = seg
                .get("meterSharePct")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let pts = (share > 0.0).then(|| (pct * share) / 100.0 / reqs as f64);
            let unit = seg
                .get("unit")
                .or_else(|| last.get("unit"))
                .and_then(Value::as_str)
                .unwrap_or(METER_POINTS_UNIT);
            let cls = seg
                .get("classification")
                .or_else(|| last.get("classification"))
                .and_then(Value::as_str)
                .unwrap_or("unpriced");
            let domain = format!("ollama:{unit}:{cls}");
            accs.entry(model.clone())
                .or_insert_with(|| Acc {
                    model,
                    domain,
                    rows: Vec::new(),
                })
                .rows
                .push((reqs, pts));
        }
    }

    let mut per_model: Vec<(String, String, Option<f64>, u64, u64)> = Vec::new();
    for (_, a) in accs {
        let total_reqs: u64 = a.rows.iter().map(|(r, _)| *r).sum();
        let seen_reqs: u64 = a
            .rows
            .iter()
            .filter_map(|(r, p)| p.map(|_| *r))
            .sum();
        let pts_per_req = (seen_reqs > 0).then(|| {
            a.rows
                .iter()
                .filter_map(|(r, p)| p.map(|v| v * *r as f64))
                .sum::<f64>()
                / seen_reqs as f64
        });
        per_model.push((a.model, a.domain, pts_per_req, total_reqs, seen_reqs));
    }

    let mut floors: HashMap<String, f64> = HashMap::new();
    for (_, dom, pts, _, seen) in &per_model {
        if *seen >= THIN_REQUESTS {
            if let Some(p) = pts.filter(|&v| v > 0.0) {
                floors
                    .entry(dom.clone())
                    .and_modify(|f| *f = f.min(p))
                    .or_insert(p);
            }
        }
    }

    let mut out: Vec<Value> = per_model
        .into_iter()
        .map(|(model, dom, pts, reqs, seen)| {
            let mult = floors
                .get(&dom)
                .and_then(|&fl| pts.filter(|&p| p > 0.0).map(|p| p / fl));
            json!({
                "provider": "ollama",
                "model": model,
                "unit": METER_POINTS_UNIT,
                "costDomain": dom,
                "requests": reqs,
                "measuredRequests": seen,
                "ptsPerReq": pts,
                "mult": mult,
            })
        })
        .collect();
    out.sort_by(|a, b| {
        let ma = a.get("mult").and_then(Value::as_f64).unwrap_or(-1.0);
        let mb = b.get("mult").and_then(Value::as_f64).unwrap_or(-1.0);
        mb.total_cmp(&ma)
    });
    out
}

fn strip_effort_suffix(model: &str) -> &str {
    for suf in ["-xhigh", "-high", "-medium", "-low"] {
        if let Some(stem) = model.strip_suffix(suf) {
            return stem;
        }
    }
    model
}

fn seed_antigravity_prices(card: &mut RateCard) {
    for (k, input, output) in [
        ("gemini-4-hydrogen", 1.5, 7.5),
        ("gemini-4-neon", 3.0, 15.0),
        ("gemini-4-carbon", 4.0, 20.0),
    ] {
        card.prices.entry(k.to_string()).or_insert(crate::run_cost::RatePrice {
            input,
            output,
            cached_input: Some(input * 0.05),
            cache_write: None,
        });
    }
}

/// Derive relative cost rows from a loaded `RateCard` (reusing `run_cost::RateCard` + `resolve_card_price`).
pub fn rate_card_rows(provider: &str, card: &RateCard, base_model: &str, models: &[String]) -> Vec<Value> {
    let lookup = |m: &str| {
        resolve_card_price(Some(card), m)
            .or_else(|| resolve_card_price(Some(card), strip_effort_suffix(m)))
            .map(|(_, p)| p.input)
    };
    let base_price = lookup(base_model);
    let mut out = Vec::new();
    for model in models {
        let price = lookup(model);
        let mult = match (price, base_price) {
            (Some(v), Some(b)) if b > 0.0 && v >= 0.0 => Some(v / b),
            _ => None,
        };
        out.push(json!({
            "provider": provider,
            "model": model,
            "unit": "usd-per-mtok",
            "costDomain": format!("{provider}:usd-per-mtok"),
            "value": price,
            "baseModel": base_model,
            "mult": mult,
        }));
    }
    out
}

mod cursor;
pub use cursor::{CURSOR_PROVIDER, cursor_cost_rows};

/// Port of `seatCostRows` (`src/cost-settings.mjs:26-32`).
pub fn seat_cost_rows(cfg: &Value, home: &Path, models: &[Value]) -> Vec<Value> {
    let enabled = enabled_provider_ids(cfg);
    let snaps = read_snapshots(&usage_history_path(home));
    let mut by_provider: HashMap<String, Vec<String>> = HashMap::new();
    for m in models {
        let Some(model) = m.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let p = m
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("ollama")
            .to_string();
        let entry = by_provider.entry(p).or_default();
        if !entry.iter().any(|x| x == model) {
            entry.push(model.to_string());
        }
    }
    let stored_cards = crate::fsx::read_json(&home.join("rate-cards.json"));
    let mut rows = Vec::new();
    for prov in &enabled {
        if prov == "ollama" {
            rows.extend(ollama_cloud_cost_rows(&snaps, &cloud_suffix_of(cfg)));
            continue;
        }
        if prov == CURSOR_PROVIDER {
            let prov_models = by_provider.remove(prov).unwrap_or_default();
            rows.extend(cursor_cost_rows(&snaps, &prov_models));
            continue;
        }
        let mut card = stored_cards
            .as_ref()
            .and_then(|v| v.get("cards").or(Some(v)))
            .and_then(|c| c.get(prov))
            .and_then(|raw| serde_json::from_value::<RateCard>(raw.clone()).ok())
            .unwrap_or_default();
        if prov == "antigravity" {
            seed_antigravity_prices(&mut card);
        }
        if card.prices.is_empty() {
            continue;
        }
        let base_model = stored_cards
            .as_ref()
            .and_then(|v| v.get("cards").or(Some(v)))
            .and_then(|c| c.get(prov))
            .and_then(|raw| raw.get("baseModel"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(match prov.as_str() {
                "antigravity" => "gemini-4-neon-medium",
                "claude" => "claude-sonnet-5-5",
                "codex" => "gpt-6.1-terra",
                _ => "",
            });
        let mut prov_models = by_provider.remove(prov).unwrap_or_default();
        if !base_model.is_empty() && !prov_models.iter().any(|m| m == base_model) {
            prov_models.insert(0, base_model.to_string());
        }
        rows.extend(rate_card_rows(prov, &card, base_model, &prov_models));
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn band_and_ollama_multipliers_match_js() {
        assert_eq!(band(Some(1.0), DEFAULT_COST_BANDS), Some(1));
        assert_eq!(band(Some(2.0), DEFAULT_COST_BANDS), Some(2));
        assert_eq!(band(Some(5.0), DEFAULT_COST_BANDS), Some(2));
        assert_eq!(band(Some(5.1), DEFAULT_COST_BANDS), Some(3));
        assert_eq!(band(None, DEFAULT_COST_BANDS), None);

        let snaps = vec![json!({
            "weeklyPctUsed": 50,
            "weeklyModels": [
                { "model": "cheap", "requests": 250, "meterSharePct": 20 },
                { "model": "dear", "requests": 250, "meterSharePct": 80 }
            ]
        })];
        let rows = ollama_cloud_cost_rows(&snaps, ":cloud");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["model"], "dear:cloud");
        assert!((rows[0]["mult"].as_f64().unwrap() - 4.0).abs() < 1e-9);
        assert_eq!(rows[1]["model"], "cheap:cloud");
        assert!((rows[1]["mult"].as_f64().unwrap() - 1.0).abs() < 1e-9);
    }
}
