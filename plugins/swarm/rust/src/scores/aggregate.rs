use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::Path;

use super::prior::{PRIOR_WEIGHT, decay_weight, fair_prior, later_ts, shrink};
use crate::aspects::{ASPECTS, GRADED_OUTCOMES, INFRA_OUTCOMES, UNIVERSAL, blank_outcomes};
use crate::contracts::{display_identity, identity_key, identity_of};
use crate::cost::band;
use crate::results::anchor_path;

pub const PROVISIONAL_N: u64 = 5;

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn score_key(val: &Value, combine_providers: bool) -> String {
    if combine_providers {
        json!([identity_of(val).model.unwrap_or_default()]).to_string()
    } else {
        identity_key(val)
    }
}

/// Port of `dedupe` (`src/scores.mjs:236-240`).
pub fn dedupe(rows: &[Value], home: &Path) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut by_key: HashMap<String, Value> = HashMap::new();
    for r in rows {
        let rd = r
            .get("resultsDir")
            .and_then(Value::as_str)
            .and_then(|p| anchor_path(p, home));
        let leaf = r.get("leaf").and_then(Value::as_str);
        let key = json!([rd, leaf]).to_string();
        if !by_key.contains_key(&key) {
            order.push(key.clone());
        }
        by_key.insert(key, r.clone());
    }
    order
        .into_iter()
        .filter_map(|k| by_key.remove(&k))
        .collect()
}

/// Port of `aggregate` (`src/scores.mjs:249-369`).
pub fn aggregate(
    rows: &[Value],
    aspect: Option<&str>,
    combine_providers: bool,
    now: i64,
    home: &Path,
) -> Value {
    let wanted: Vec<&str> = match aspect {
        Some(a) => vec![a],
        None => ASPECTS.to_vec(),
    };
    let scoped = dedupe(rows, home);
    let weights: Vec<f64> = scoped
        .iter()
        .map(|r| decay_weight(r.get("ts").and_then(Value::as_str), now))
        .collect();

    let key_for = |val: &Value| score_key(val, combine_providers);

    let mut infra: HashMap<String, Value> = HashMap::new();
    for r in &scoped {
        let outcome = r.get("outcome").and_then(Value::as_str).unwrap_or("");
        if !INFRA_OUTCOMES.contains(&outcome) {
            continue;
        }
        let k = key_for(r);
        let ident = identity_of(r);
        if let Some(entry) = infra.get_mut(&k) {
            let n = entry.get("n").and_then(Value::as_u64).unwrap_or(0) + 1;
            entry["n"] = json!(n);
        } else {
            let mut obj = Map::new();
            if ident.explicit {
                if let Some(p) = ident.provider {
                    obj.insert("provider".to_string(), Value::String(p));
                }
            }
            obj.insert(
                "model".to_string(),
                Value::String(ident.model.unwrap_or_default()),
            );
            obj.insert("n".to_string(), json!(1));
            infra.insert(k, Value::Object(obj));
        }
    }

    let mut aspects_out = Vec::new();
    for a in wanted {
        struct CellAcc {
            provider: Option<String>,
            providers: Vec<String>,
            model: String,
            n: u64,
            sum: f64,
            wsum: f64,
            wgsum: f64,
            last_graded: Option<String>,
            outcomes: Map<String, Value>,
        }
        let mut cells: HashMap<String, CellAcc> = HashMap::new();
        for (idx, r) in scoped.iter().enumerate() {
            let outcome = r.get("outcome").and_then(Value::as_str).unwrap_or("");
            if INFRA_OUTCOMES.contains(&outcome) {
                continue;
            }
            let grade = r.get("grades").and_then(|g| g.get(a)).and_then(Value::as_f64);
            let ungraded = !GRADED_OUTCOMES.contains(&outcome);
            if grade.is_none() && !ungraded {
                continue;
            }
            let ident = identity_of(r);
            let k = key_for(r);
            let cell = cells.entry(k).or_insert_with(|| CellAcc {
                provider: if !combine_providers && ident.explicit {
                    ident.provider.clone()
                } else {
                    None
                },
                providers: Vec::new(),
                model: ident.model.clone().unwrap_or_default(),
                n: 0,
                sum: 0.0,
                wsum: 0.0,
                wgsum: 0.0,
                last_graded: None,
                outcomes: blank_outcomes(),
            });
            if combine_providers {
                if let Some(p) = ident.provider {
                    if !cell.providers.contains(&p) {
                        cell.providers.push(p);
                        cell.providers.sort();
                    }
                }
            } else if ident.explicit && ident.provider.is_some() {
                cell.provider = ident.provider;
            }
            if let Some(cnt) = cell.outcomes.get(outcome).and_then(Value::as_u64) {
                cell.outcomes.insert(outcome.to_string(), json!(cnt + 1));
            }
            if let Some(g) = grade {
                cell.n += 1;
                cell.sum += g;
                cell.wsum += weights[idx];
                cell.wgsum += weights[idx] * g;
                cell.last_graded =
                    later_ts(cell.last_graded.as_deref(), r.get("ts").and_then(Value::as_str));
            }
        }

        let raw: Vec<(CellAcc, Option<f64>, f64, Option<f64>)> = cells
            .into_values()
            .map(|c| {
                let mean = (c.n > 0).then(|| round2(c.sum / c.n as f64));
                let weight = round2(c.wsum);
                let decayed = if c.wsum > 0.0 {
                    Some(round2(c.wgsum / c.wsum))
                } else {
                    mean
                };
                (c, mean, weight, decayed)
            })
            .collect();
        let decayed_means: Vec<Option<f64>> = raw.iter().map(|(_, _, _, d)| *d).collect();
        let prior = fair_prior(&decayed_means);

        let mut list: Vec<Value> = raw
            .into_iter()
            .map(|(c, mean, weight, decayed)| {
                let weighted = shrink(decayed, weight, prior, PRIOR_WEIGHT);
                let mut obj = Map::new();
                if combine_providers {
                    obj.insert("providers".to_string(), json!(c.providers));
                } else if let Some(p) = c.provider {
                    obj.insert("provider".to_string(), Value::String(p));
                }
                obj.insert("model".to_string(), Value::String(c.model));
                obj.insert("n".to_string(), json!(c.n));
                obj.insert("mean".to_string(), json!(mean));
                obj.insert("weight".to_string(), json!(weight));
                obj.insert("decayedMean".to_string(), json!(decayed));
                obj.insert("weighted".to_string(), json!(weighted));
                obj.insert("provisional".to_string(), json!(c.n < PROVISIONAL_N));
                obj.insert("lastGraded".to_string(), json!(c.last_graded));
                obj.insert("outcomes".to_string(), Value::Object(c.outcomes));
                Value::Object(obj)
            })
            .collect();
        list.sort_by(|x, y| {
            let wx = x.get("weighted").and_then(Value::as_f64).unwrap_or(-1.0);
            let wy = y.get("weighted").and_then(Value::as_f64).unwrap_or(-1.0);
            wy.total_cmp(&wx)
                .then_with(|| display_identity(x).cmp(&display_identity(y)))
        });
        aspects_out.push(json!({
            "aspect": a,
            "universal": UNIVERSAL.contains(&a),
            "cells": list,
            "prior": prior,
        }));
    }

    let mut infra_list: Vec<Value> = infra.into_values().collect();
    infra_list.sort_by(|x, y| {
        let nx = x.get("n").and_then(Value::as_u64).unwrap_or(0);
        let ny = y.get("n").and_then(Value::as_u64).unwrap_or(0);
        ny.cmp(&nx)
            .then_with(|| display_identity(x).cmp(&display_identity(y)))
    });
    json!({ "aspects": aspects_out, "infra": infra_list })
}

/// Port of `overall` (`src/scores.mjs:380-433`).
pub fn overall(rows: &[Value], combine_providers: bool, now: i64, home: &Path) -> Value {
    let report = aggregate(rows, None, combine_providers, now, home);
    let universals: Vec<&Value> = report["aspects"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter(|a| a.get("universal").and_then(Value::as_bool) == Some(true))
                .collect()
        })
        .unwrap_or_default();
    let key_for = |val: &Value| score_key(val, combine_providers);
    let mut by_model: HashMap<String, Value> = HashMap::new();
    for a in &universals {
        let aname = a.get("aspect").and_then(Value::as_str).unwrap_or("");
        for c in a["cells"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            let k = key_for(c);
            let ident = identity_of(c);
            let entry = by_model.entry(k).or_insert_with(|| {
                let mut obj = Map::new();
                if combine_providers {
                    obj.insert("providers".to_string(), json!([]));
                } else if ident.explicit {
                    if let Some(p) = ident.provider.clone() {
                        obj.insert("provider".to_string(), Value::String(p));
                    }
                }
                obj.insert(
                    "model".to_string(),
                    Value::String(ident.model.clone().unwrap_or_default()),
                );
                obj.insert("n".to_string(), json!(0));
                obj.insert("wtds".to_string(), json!({}));
                Value::Object(obj)
            });
            if combine_providers {
                let mut provs: Vec<String> = entry["providers"]
                    .as_array()
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                let incoming: Vec<String> = c
                    .get("providers")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_else(|| ident.provider.into_iter().collect());
                for p in incoming {
                    if !p.is_empty() && !provs.contains(&p) {
                        provs.push(p);
                    }
                }
                provs.sort();
                entry["providers"] = json!(provs);
            }
            if let Some(w) = c.get("weighted").and_then(Value::as_f64) {
                entry["wtds"][aname] = json!(w);
            }
            let cn = c.get("n").and_then(Value::as_u64).unwrap_or(0);
            let cur_n = entry.get("n").and_then(Value::as_u64).unwrap_or(0);
            entry["n"] = json!(cur_n.max(cn));
        }
    }
    let mut cells: Vec<Value> = by_model
        .into_values()
        .map(|mut c| {
            let got: Vec<f64> = universals
                .iter()
                .filter_map(|a| {
                    let aname = a.get("aspect")?.as_str()?;
                    c["wtds"].get(aname).and_then(Value::as_f64)
                })
                .collect();
            let combined =
                (!got.is_empty()).then(|| round2(got.iter().sum::<f64>() / got.len() as f64));
            c["combined"] = json!(combined);
            c
        })
        .collect();
    cells.sort_by(|x, y| {
        let cx = x.get("combined").and_then(Value::as_f64).unwrap_or(-1.0);
        let cy = y.get("combined").and_then(Value::as_f64).unwrap_or(-1.0);
        cy.total_cmp(&cx)
            .then_with(|| display_identity(x).cmp(&display_identity(y)))
    });
    json!({ "cells": cells })
}

pub fn dominates(a_wtd: f64, a_mult: f64, b_wtd: f64, b_mult: f64) -> bool {
    a_wtd >= b_wtd && a_mult <= b_mult && (a_wtd > b_wtd || a_mult < b_mult)
}

/// Port of `frontier` (`src/scores.mjs:452-494`).
pub fn frontier(
    rows: &[Value],
    costs: &[Value],
    bands: [f64; 2],
    now: i64,
    home: &Path,
    can_dominate: Option<&dyn Fn(&Value) -> bool>,
) -> Vec<Value> {
    let mut cost_by_key: HashMap<String, &Value> = HashMap::new();
    for c in costs {
        cost_by_key.insert(identity_key(c), c);
    }
    let ov = overall(rows, false, now, home);
    let cells = ov["cells"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mut entries: Vec<Value> = cells
        .iter()
        .map(|c| {
            let mut obj = Map::new();
            if let Some(p) = c.get("provider").and_then(Value::as_str) {
                obj.insert("provider".to_string(), Value::String(p.to_string()));
            }
            obj.insert("model".to_string(), c["model"].clone());
            obj.insert("wtd".to_string(), c["combined"].clone());
            obj.insert("n".to_string(), c["n"].clone());
            obj.insert("multiplier".to_string(), Value::Null);
            obj.insert("band".to_string(), Value::Null);
            obj.insert("onFrontier".to_string(), json!(false));
            obj.insert("dominatedBy".to_string(), Value::Null);
            let key = identity_key(c);
            if let Some(cost) = cost_by_key.get(&key) {
                obj.insert(
                    "multiplier".to_string(),
                    cost.get("mult").cloned().unwrap_or(Value::Null),
                );
                if let Some(dom) = cost.get("costDomain") {
                    obj.insert("costDomain".to_string(), dom.clone());
                }
            }
            Value::Object(obj)
        })
        .collect();

    let snapshot = entries.clone();
    for (idx, e) in entries.iter_mut().enumerate() {
        let (Some(wtd), Some(mult)) = (
            e.get("wtd").and_then(Value::as_f64),
            e.get("multiplier").and_then(Value::as_f64),
        ) else {
            continue;
        };
        let dom = e.get("costDomain").and_then(Value::as_str);
        let dominator = snapshot.iter().enumerate().find(|(j, p)| {
            if *j == idx {
                return false;
            }
            if can_dominate.is_some_and(|f| !f(p)) {
                return false;
            }
            if p.get("costDomain").and_then(Value::as_str) != dom {
                return false;
            }
            match (
                p.get("wtd").and_then(Value::as_f64),
                p.get("multiplier").and_then(Value::as_f64),
            ) {
                (Some(pw), Some(pm)) => dominates(pw, pm, wtd, mult),
                _ => false,
            }
        });
        if let Some((_, d)) = dominator {
            e["dominatedBy"] = Value::String(display_identity(d));
        } else {
            e["onFrontier"] = json!(true);
        }
        e["band"] = json!(band(Some(mult), bands));
    }
    entries
}
