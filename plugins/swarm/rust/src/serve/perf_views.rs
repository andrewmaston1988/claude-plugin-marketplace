use std::collections::{BTreeMap, BTreeSet, HashMap};

use serde_json::{Map, Value, json};

use crate::aspects::{INFRA_OUTCOMES, blank_outcomes};
use crate::cost_view::{compare_identity, providers_of, sole_provider, verdicts_in};
use crate::supersession::{
    is_ready, ranked_hiding, ready_map, successor_pitch, supersession_key, supersession_reading,
};

/// Port of `rankCells` (`src/serve/perf-views.mjs:16-37`).
pub fn rank_cells(cells: &[Value], cloud_suffix: &str, view: Option<&Value>) -> Vec<Value> {
    let ready = ready_map(cells, sole_provider);
    let reading = supersession_reading(
        cells,
        sole_provider,
        |_| false,
        cloud_suffix,
        |p, m| is_ready(ready.get(&supersession_key(p, m)).copied().unwrap_or(0)),
        |_, _| true,
    );
    let mut rank_of: HashMap<String, usize> = HashMap::new();
    for (i, cell) in cells.iter().enumerate() {
        if let Some(m) = cell.get("model").and_then(Value::as_str) {
            rank_of.insert(m.to_string(), i + 1);
        }
    }
    let sections = view
        .and_then(|v| v.get("sections"))
        .and_then(Value::as_array);
    let mut pitch_of: HashMap<String, String> = HashMap::new();
    for (key, successor) in &reading.pending {
        let Ok(parts) = serde_json::from_str::<(String, String)>(key) else {
            continue;
        };
        let (provider, elder) = parts;
        let section = sections.and_then(|list| {
            list.iter().find(|s| {
                let sp = s
                    .get("provider")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("unqualified");
                sp == provider
            })
        });
        let verdicts = verdicts_in(section, &elder);
        let pitch = successor_pitch(Some(&elder), rank_of.get(&elder).copied(), &verdicts, 0);
        pitch_of.insert(supersession_key(&provider, successor), pitch);
    }

    cells
        .iter()
        .map(|cell| {
            let model = cell.get("model").and_then(Value::as_str).unwrap_or("");
            let key = supersession_key(&sole_provider(cell), model);
            let by = reading.superseded.get(&key);
            let next = reading.pending.get(&key);
            let pitch = pitch_of.get(&key);
            let mut obj = cell.as_object().cloned().unwrap_or_default();
            let n = cell.get("n").and_then(Value::as_u64).unwrap_or(0);
            obj.insert("provisional".into(), json!(!is_ready(n)));
            if let Some(by) = by {
                obj.insert("supersededBy".into(), json!(by));
            } else {
                if let Some(next) = next {
                    obj.insert("pendingSuccessor".into(), json!(next));
                }
                if let Some(pitch) = pitch {
                    obj.insert("pitch".into(), json!(pitch));
                }
            }
            Value::Object(obj)
        })
        .collect()
}

/// Port of `coverage` (`src/serve/perf-views.mjs:38-69`).
pub fn coverage(report: &Value) -> Value {
    let aspect_list = report
        .get("aspects")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let aspects: Vec<String> = aspect_list
        .iter()
        .filter_map(|a| a.get("aspect").and_then(Value::as_str).map(str::to_string))
        .collect();

    let mut model_providers: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut by_key: HashMap<(String, String), &Value> = HashMap::new();
    for a in aspect_list {
        let aspect = a.get("aspect").and_then(Value::as_str).unwrap_or("");
        let Some(cells) = a.get("cells").and_then(Value::as_array) else {
            continue;
        };
        for c in cells {
            let Some(model) = c.get("model").and_then(Value::as_str) else {
                continue;
            };
            let entry = model_providers.entry(model.to_string()).or_default();
            for p in providers_of(c) {
                entry.insert(p);
            }
            by_key.insert((aspect.to_string(), model.to_string()), c);
        }
    }

    let models: Vec<String> = model_providers.keys().cloned().collect();
    let identities: Vec<Value> = models
        .iter()
        .map(|model| {
            let providers: Vec<&String> = model_providers[model].iter().collect();
            json!({ "model": model, "label": model, "providers": providers })
        })
        .collect();

    let mut cells = Vec::with_capacity(models.len() * aspects.len());
    for model in &models {
        let providers: Vec<&String> = model_providers[model].iter().collect();
        for aspect in &aspects {
            let c = by_key.get(&(aspect.clone(), model.clone())).copied();
            let n = c.and_then(|v| v.get("n")).and_then(Value::as_u64).unwrap_or(0);
            let provisional = c
                .and_then(|v| v.get("provisional"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            cells.push(json!({
                "model": model,
                "label": model,
                "providers": providers,
                "aspect": aspect,
                "n": n,
                "provisional": provisional,
            }));
        }
    }

    json!({
        "aspects": aspects,
        "models": models,
        "identities": identities,
        "cells": cells,
    })
}

/// Port of `reliability` (`src/serve/perf-views.mjs:77-102`).
pub fn reliability(live_rows: &[Value], domain: Option<&str>) -> Vec<Value> {
    struct Entry {
        model: String,
        providers: BTreeSet<String>,
        total: u64,
        infra: u64,
        by_outcome: Map<String, Value>,
    }

    let mut by_model: HashMap<String, Entry> = HashMap::new();
    let of_kind = |r: &&Value| domain.is_none_or(|d| r.get("domain").and_then(Value::as_str) == Some(d));
    for r in live_rows.iter().filter(of_kind) {
        let model = r.get("model").and_then(Value::as_str).unwrap_or("").to_string();
        let entry = by_model.entry(model.clone()).or_insert_with(|| Entry {
            model,
            providers: BTreeSet::new(),
            total: 0,
            infra: 0,
            by_outcome: blank_outcomes(),
        });
        for p in providers_of(r) {
            entry.providers.insert(p);
        }
        let outcome = r.get("outcome").and_then(Value::as_str).unwrap_or("");
        if INFRA_OUTCOMES.contains(&outcome) {
            entry.infra += 1;
        } else {
            entry.total += 1;
        }
        let cur = entry
            .by_outcome
            .get(outcome)
            .and_then(Value::as_u64)
            .unwrap_or(0);
        entry.by_outcome.insert(outcome.to_string(), json!(cur + 1));
    }

    let mut out: Vec<Value> = by_model
        .into_values()
        .map(|e| {
            let providers: Vec<String> = e.providers.into_iter().collect();
            json!({
                "model": e.model,
                "label": e.model,
                "providers": providers,
                "total": e.total,
                "infra": e.infra,
                "byOutcome": Value::Object(e.by_outcome),
            })
        })
        .collect();
    out.sort_by(|a, b| {
        let ta = a.get("total").and_then(Value::as_u64).unwrap_or(0);
        let tb = b.get("total").and_then(Value::as_u64).unwrap_or(0);
        tb.cmp(&ta).then_with(|| compare_identity(a, b))
    });
    out
}

/// Port of `leaders` (`src/serve/perf-views.mjs:108-128`).
pub fn leaders(
    report: &Value,
    k: usize,
    overall_cells: Option<&[Value]>,
    cloud_suffix: &str,
) -> Vec<Value> {
    let aspect_list = report
        .get("aspects")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    aspect_list
        .iter()
        .map(|a| {
            let aspect = a.get("aspect").and_then(Value::as_str).unwrap_or("");
            let cells = a
                .get("cells")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let superseded = overall_cells
                .map(|ov| ranked_hiding(ov, sole_provider, cloud_suffix, Some(cells)).superseded)
                .unwrap_or_default();
            let mut eligible: Vec<&Value> = cells
                .iter()
                .filter(|c| {
                    let weighted = c.get("weighted").and_then(Value::as_f64);
                    let model = c.get("model").and_then(Value::as_str).unwrap_or("");
                    weighted.is_some()
                        && !superseded.contains_key(&supersession_key(&sole_provider(c), model))
                })
                .collect();
            eligible.sort_by(|x, y| {
                let wx = x.get("weighted").and_then(Value::as_f64).unwrap_or(0.0);
                let wy = y.get("weighted").and_then(Value::as_f64).unwrap_or(0.0);
                wy.total_cmp(&wx).then_with(|| compare_identity(x, y))
            });
            let top: Vec<Value> = eligible
                .into_iter()
                .take(k)
                .map(|c| {
                    let model = c.get("model").and_then(Value::as_str).unwrap_or("");
                    json!({
                        "model": model,
                        "label": model,
                        "providers": providers_of(c),
                        "weighted": c.get("weighted").cloned().unwrap_or(Value::Null),
                        "n": c.get("n").cloned().unwrap_or(Value::Null),
                        "provisional": c.get("provisional").cloned().unwrap_or(Value::Null),
                    })
                })
                .collect();
            json!({ "aspect": aspect, "top": top })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reliability_counts_infra_separately_from_total() {
        let rows = vec![
            json!({"model": "a", "provider": "codex", "outcome": "completed"}),
            json!({"model": "a", "provider": "codex", "outcome": "rate-limited"}),
            json!({"model": "b", "provider": "claude", "outcome": "completed"}),
            json!({"model": "b", "provider": "claude", "outcome": "completed"}),
        ];
        let rel = reliability(&rows, None);
        assert_eq!(rel[0]["model"], "b");
        assert_eq!(rel[0]["total"], 2);
        assert_eq!(rel[1]["model"], "a");
        assert_eq!(rel[1]["total"], 1);
        assert_eq!(rel[1]["infra"], 1);
    }

    #[test]
    fn counts_only_the_work_of_the_kind_asked_for() {
        let rows = vec![
            json!({"model": "a", "provider": "codex", "domain": "rust", "outcome": "failed"}),
            json!({"model": "a", "provider": "codex", "domain": "web", "outcome": "completed"}),
            json!({"model": "b", "provider": "codex", "domain": "web", "outcome": "completed"}),
        ];
        let rust = reliability(&rows, Some("rust"));
        assert_eq!(rust.len(), 1);
        assert_eq!(rust[0]["model"], "a");
        assert_eq!(rust[0]["total"], 1);
        assert_eq!(reliability(&rows, None).len(), 2);
    }

    #[test]
    fn marks_a_ranking_row_with_few_grades() {
        let cells = [
            json!({"model": "many", "providers": ["codex"], "n": 5, "combined": 8.0}),
            json!({"model": "few", "providers": ["codex"], "n": 4, "combined": 7.0}),
        ];
        let ranked = rank_cells(&cells, ":cloud", None);
        assert_eq!(ranked[0]["provisional"], false);
        assert_eq!(ranked[1]["provisional"], true);
    }

    #[test]
    fn coverage_builds_dense_model_by_aspect_grid() {
        let report = json!({
            "aspects": [
                {"aspect": "depth", "cells": [{"model": "m1", "providers": ["codex"], "n": 6, "provisional": false}]},
                {"aspect": "code", "cells": [{"model": "m2", "providers": ["claude"], "n": 2, "provisional": true}]}
            ]
        });
        let cov = coverage(&report);
        assert_eq!(cov["models"], json!(["m1", "m2"]));
        assert_eq!(cov["cells"].as_array().unwrap().len(), 4);
        assert_eq!(cov["cells"][1]["n"], 0);
        assert_eq!(cov["cells"][1]["provisional"], true);
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn leaders_excludes_outcomes_only_and_caps_at_k() {
        let report = json!({
            "aspects": [{
                "aspect": "correctness",
                "universal": true,
                "cells": [
                    { "model": "m1", "n": 10, "weighted": 9.2 },
                    { "model": "m2", "n": 10, "weighted": 8.8 },
                    { "model": "m3", "n": 10, "weighted": 8.1 },
                    { "model": "m4", "n": 10, "weighted": 7.5 },
                    { "model": "outcomes-only", "n": 0 }
                ]
            }]
        });
        let out = leaders(&report, 2, None, ":cloud");
        assert_eq!(out.len(), 1);
        let top = out[0]["top"].as_array().unwrap();
        assert_eq!(top.len(), 2);
        assert_eq!(top[0]["model"], json!("m1"));
        assert_eq!(top[1]["model"], json!("m2"));
    }
}
