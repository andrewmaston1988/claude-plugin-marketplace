use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

use serde_json::{Value, json};

use crate::contracts::identity_of;

/// Below this many grades a score beside a cost is marked provisional. The rankings have a lower limit, `PROVISIONAL_N`.
const FEW_COST_GRADES: u64 = 20;

pub fn providers_of(value: &Value) -> Vec<String> {
    let mut providers: Vec<String> = value
        .get("providers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let ident = identity_of(value);
    if let Some(p) = ident.provider {
        if !p.is_empty() && !providers.contains(&p) {
            providers.push(p);
        }
    }
    providers.sort();
    providers.dedup();
    providers
}

pub fn sole_provider(cell: &Value) -> String {
    let providers = providers_of(cell);
    if providers.len() == 1 {
        providers.into_iter().next().unwrap()
    } else {
        "unqualified".to_string()
    }
}

pub fn display_of(value: &Value) -> String {
    crate::contracts::display_identity(value)
}

pub fn compare_identity(a: &Value, b: &Value) -> Ordering {
    display_of(a).cmp(&display_of(b))
}

pub fn verdicts_in(section: Option<&Value>, model: &str) -> Vec<&'static str> {
    let Some(sec) = section else {
        return Vec::new();
    };
    let Some(points) = sec.get("points").and_then(Value::as_array) else {
        return Vec::new();
    };
    let Some(at) = points
        .iter()
        .find(|p| p.get("model").and_then(Value::as_str) == Some(model))
    else {
        return Vec::new();
    };
    if sec.get("best").is_some_and(|b| b == at) {
        return vec!["best value"];
    }
    if at.get("onFrontier").and_then(Value::as_bool) == Some(true) {
        return vec!["frontier"];
    }
    Vec::new()
}

fn norm_provider(raw: &str) -> String {
    let s = raw.to_ascii_lowercase();
    if s.contains("claude") || s.contains("anthropic") {
        "claude".to_string()
    } else if s.contains("codex") || s.contains("openai") {
        "codex".to_string()
    } else if s.contains("cursor") {
        "cursor".to_string()
    } else if s.contains("antigravity") || s.contains("gemini") {
        "antigravity".to_string()
    } else if s.contains("ollama") {
        "ollama".to_string()
    } else if s.is_empty() {
        "unknown".to_string()
    } else {
        s
    }
}

/// Build canonical per-provider cost sections (points, spread, Pareto frontier, coins,
/// and `value_margin` best-value hero) as the single source of truth for `/api/cost`.
pub fn build_cost_sections(
    cost_rows: &[Value],
    frontier_points: &[Value],
    value_margin: f64,
) -> Vec<Value> {
    let mut point_by_model: HashMap<(String, String), &Value> = HashMap::new();
    let mut point_by_name: HashMap<String, &Value> = HashMap::new();
    for pt in frontier_points {
        let Some(model) = pt.get("model").and_then(Value::as_str) else {
            continue;
        };
        let prov = pt
            .get("provider")
            .and_then(Value::as_str)
            .map(norm_provider)
            .unwrap_or_default();
        if !prov.is_empty() {
            point_by_model.insert((prov, model.to_string()), pt);
        }
        point_by_name.entry(model.to_string()).or_insert(pt);
    }

    let mut by_provider: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
    for r in cost_rows {
        if r.get("supersededBy").and_then(Value::as_str).is_some() {
            continue;
        }
        let prov = norm_provider(r.get("provider").and_then(Value::as_str).unwrap_or(""));
        by_provider.entry(prov).or_default().push(r);
    }

    by_provider
        .into_iter()
        .map(|(provider, list)| {
            let min_val = list
                .iter()
                .filter_map(|r| r.get("value").and_then(Value::as_f64))
                .filter(|v| *v > 0.0)
                .reduce(f64::min);

            let raw_mults: Vec<Option<f64>> = list
                .iter()
                .map(|r| {
                    let val = r.get("value").and_then(Value::as_f64).filter(|v| *v > 0.0);
                    r.get("mult")
                        .or_else(|| r.get("multiplier"))
                        .and_then(Value::as_f64)
                        .filter(|m| *m > 0.0)
                        .or_else(|| Some(val? / min_val?))
                })
                .collect();

            let min_mult = raw_mults.iter().flatten().copied().reduce(f64::min);
            let max_mult = raw_mults.iter().flatten().copied().reduce(f64::max);

            let mut rows: Vec<Value> = list
                .iter()
                .enumerate()
                .map(|(idx, r)| {
                    let model = r.get("model").and_then(Value::as_str).unwrap_or("").to_string();
                    let val = r.get("value").and_then(Value::as_f64).filter(|v| *v > 0.0);
                    let mult = raw_mults[idx];
                    let unmeasured = r.get("unmeasured").and_then(Value::as_bool).unwrap_or(false)
                        || (val.is_none() && mult.is_none());
                    let coins: Option<u64> = if unmeasured {
                        None
                    } else if let Some(c) = r.get("coins").and_then(Value::as_u64) {
                        Some(c)
                    } else if let (Some(m), Some(lo), Some(hi)) = (mult, min_mult, max_mult) {
                        if (hi - lo).abs() < f64::EPSILON {
                            Some(1)
                        } else {
                            let frac = (m.ln() - lo.ln()) / (hi.ln() - lo.ln());
                            Some((1.0 + frac * 4.0).round().clamp(1.0, 5.0) as u64)
                        }
                    } else {
                        None
                    };
                    let pt = point_by_model
                        .get(&(provider.clone(), model.clone()))
                        .or_else(|| point_by_name.get(&model))
                        .copied();
                    let wtd = pt.and_then(|p| p.get("wtd").and_then(Value::as_f64));
                    let n = pt.and_then(|p| p.get("n").and_then(Value::as_u64)).unwrap_or(0);
                    let provisional = n > 0 && n < FEW_COST_GRADES;
                    let on_frontier = pt
                        .and_then(|p| p.get("onFrontier").and_then(Value::as_bool))
                        .unwrap_or(false);
                    let dominated_by = pt
                        .and_then(|p| p.get("dominatedBy").and_then(Value::as_str))
                        .map(str::to_string);
                    let measured_requests = r
                        .get("measuredRequests")
                        .or_else(|| r.get("requests"))
                        .and_then(Value::as_u64);
                    let evidence = r
                        .get("evidence")
                        .or_else(|| r.get("source"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    json!({
                        "provider": provider,
                        "model": model,
                        "value": val,
                        "multiplier": mult,
                        "coins": coins,
                        "weighted": wtd,
                        "n": n,
                        "provisional": provisional,
                        "unmeasured": unmeasured,
                        "onFrontier": on_frontier,
                        "dominatedBy": dominated_by,
                        "measuredRequests": measured_requests,
                        "evidence": evidence,
                    })
                })
                .collect();

            rows.sort_by(|a, b| {
                let ua = a["unmeasured"].as_bool().unwrap_or(true);
                let ub = b["unmeasured"].as_bool().unwrap_or(true);
                ua.cmp(&ub).then_with(|| {
                    let ma = a["multiplier"].as_f64().unwrap_or(999.0);
                    let mb = b["multiplier"].as_f64().unwrap_or(999.0);
                    ma.partial_cmp(&mb).unwrap_or(Ordering::Equal)
                })
            });

            let has_graded = rows.iter().any(|r| r["weighted"].as_f64().is_some());
            let all_unmeasured = rows.iter().all(|r| r["unmeasured"].as_bool().unwrap_or(true));
            let eligible: Vec<&Value> = rows
                .iter()
                .filter(|r| {
                    r["weighted"].as_f64().is_some()
                        && r["multiplier"].as_f64().is_some()
                        && !r["provisional"].as_bool().unwrap_or(false)
                })
                .collect();

            let lead = eligible.iter().copied().max_by(|a, b| {
                a["weighted"]
                    .as_f64()
                    .unwrap_or(-1.0)
                    .partial_cmp(&b["weighted"].as_f64().unwrap_or(-1.0))
                    .unwrap_or(Ordering::Equal)
            });

            let best_row = lead.and_then(|l| {
                let lead_wtd = l["weighted"].as_f64()?;
                eligible
                    .iter()
                    .copied()
                    .filter(|r| r["weighted"].as_f64().unwrap_or(-1.0) >= lead_wtd - value_margin)
                    .min_by(|a, b| {
                        let ma = a["multiplier"].as_f64().unwrap_or(f64::INFINITY);
                        let mb = b["multiplier"].as_f64().unwrap_or(f64::INFINITY);
                        ma.partial_cmp(&mb).unwrap_or(Ordering::Equal).then_with(|| {
                            b["weighted"]
                                .as_f64()
                                .unwrap_or(-1.0)
                                .partial_cmp(&a["weighted"].as_f64().unwrap_or(-1.0))
                                .unwrap_or(Ordering::Equal)
                        })
                    })
            });

            let best = match (best_row, lead) {
                (Some(b), Some(l)) => {
                    let bm = b["model"].as_str().unwrap_or("");
                    let lm = l["model"].as_str().unwrap_or("");
                    let bw = b["weighted"].as_f64().unwrap_or(0.0);
                    let lw = l["weighted"].as_f64().unwrap_or(0.0);
                    let bmult = b["multiplier"].as_f64().unwrap_or(0.0);
                    let lmult = l["multiplier"].as_f64().unwrap_or(0.0);
                    let q = if lw > 0.0 {
                        Some(((bw / lw) * 100.0).round() as i64)
                    } else {
                        None
                    };
                    let claim = if bm == lm {
                        "the top score here, at the lowest cost that reaches it".to_string()
                    } else if lmult > 0.0 && q.is_some() {
                        format!(
                            "{}% of {}'s score at {}% of its cost",
                            q.unwrap(),
                            lm,
                            ((bmult / lmult) * 100.0).round() as i64
                        )
                    } else {
                        "on the value frontier".to_string()
                    };
                    json!({
                        "model": bm,
                        "weighted": bw,
                        "multiplier": bmult,
                        "coins": b["coins"],
                        "scorePctOfLead": q,
                        "claim": claim,
                    })
                }
                _ => Value::Null,
            };

            json!({
                "provider": provider,
                "hasGraded": has_graded,
                "allUnmeasured": all_unmeasured,
                "leadScore": lead.and_then(|l| l["weighted"].as_f64()),
                "best": best,
                "rows": rows,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_cost_sections_picks_cheapest_within_value_margin_of_leader() {
        let costs = vec![
            json!({ "provider": "claude", "model": "haiku", "value": 1.0, "mult": 0.3 }),
            json!({ "provider": "claude", "model": "sonnet", "value": 3.0, "mult": 1.0 }),
            json!({ "provider": "claude", "model": "opus", "value": 15.0, "mult": 5.0 }),
        ];
        let frontier = vec![
            json!({ "provider": "claude", "model": "haiku", "wtd": 7.2, "n": 20, "onFrontier": true }),
            json!({ "provider": "claude", "model": "sonnet", "wtd": 8.8, "n": 20, "onFrontier": true }),
            json!({ "provider": "claude", "model": "opus", "wtd": 9.0, "n": 20, "onFrontier": true }),
        ];
        let sections = build_cost_sections(&costs, &frontier, 0.3);
        assert_eq!(sections.len(), 1);
        assert_eq!(sections[0]["best"]["model"], json!("sonnet"));
        assert!(sections[0]["best"]["claim"].as_str().unwrap().contains("of opus's score"));
    }
}
