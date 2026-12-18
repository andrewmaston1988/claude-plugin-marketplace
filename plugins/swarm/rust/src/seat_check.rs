use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::clock::now_ms;
use crate::contracts::{identity_key, identity_of};
use crate::cost::{cloud_suffix_of, cost_settings, seat_cost_rows};
use crate::discovery::collapse_roster;
use crate::manifest::task_policy::is_agentless;
use crate::provider::match_denylist;
use crate::roster::{model_roster, provider_enabled, visible_provider_models};
use crate::scores::{read_rows, scores_path};
use crate::seats::{SeatEntry, SeatRefusal, seat_refusals, seat_report, seatable_frontier};

pub struct SeatedModelsResult {
    pub models: Vec<Value>,
    pub seats: Vec<SeatEntry>,
}

/// Port of `seatedModels` (`src/seat-check.mjs:22-63`).
pub fn seated_models(plan: &Value) -> SeatedModelsResult {
    let mut order: Vec<String> = Vec::new();
    let mut by_model: HashMap<String, (Value, Vec<String>, Option<String>)> = HashMap::new();
    let mut seats: Vec<SeatEntry> = Vec::new();

    let mut add = |val: &Value, leaf: String, digest: bool| {
        let ident = identity_of(val);
        let Some(model) = ident.model else {
            return;
        };
        let reason = val
            .get("seatReason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let mut id_obj = Map::new();
        if let Some(p) = ident.provider {
            id_obj.insert("provider".to_string(), Value::String(p));
        }
        id_obj.insert("model".to_string(), Value::String(model));
        let id_val = Value::Object(id_obj);
        let key = identity_key(&id_val);
        seats.push(SeatEntry {
            identity: id_val.clone(),
            leaf: leaf.clone(),
            seat_reason: reason.clone(),
            digest,
        });
        if let Some(entry) = by_model.get_mut(&key) {
            entry.1.push(leaf);
            if entry.2.is_none() {
                entry.2 = reason;
            }
        } else {
            order.push(key.clone());
            by_model.insert(key, (id_val, vec![leaf], reason));
        }
    };

    let mut add_task = |t: &Value| {
        if is_agentless(t) {
            return;
        }
        let id = t.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        add(t, id.clone(), false);
        if let Some(fm) = t.get("fallbackModel").and_then(Value::as_str) {
            let mut fb = Map::new();
            if let Some(fp) = t.get("fallbackProvider").and_then(Value::as_str) {
                fb.insert("provider".to_string(), Value::String(fp.to_string()));
            }
            fb.insert("model".to_string(), Value::String(fm.to_string()));
            if let Some(r) = t.get("seatReason") {
                fb.insert("seatReason".to_string(), r.clone());
            }
            add(&Value::Object(fb), format!("{id} fallback"), false);
        }
    };

    if let Some(tasks) = plan.get("tasks").and_then(Value::as_array) {
        for t in tasks {
            if let Some(children) = t
                .get("childPlan")
                .and_then(|c| c.get("tasks"))
                .and_then(Value::as_array)
            {
                for c in children {
                    add_task(c);
                }
                continue;
            }
            add_task(t);
        }
    }
    if let Some(digest) = plan.get("digest").filter(|d| d.get("model").is_some()) {
        add(digest, "digest".to_string(), true);
    }

    let models = order
        .into_iter()
        .filter_map(|k| by_model.remove(&k))
        .map(|(id_val, leaves, reason)| {
            let mut obj = id_val.as_object().cloned().unwrap_or_default();
            obj.insert("leaves".to_string(), json!(leaves));
            if let Some(r) = reason {
                obj.insert("seatReason".to_string(), Value::String(r));
            }
            Value::Object(obj)
        })
        .collect();

    SeatedModelsResult { models, seats }
}

/// Port of `launchableRoster` (`src/seat-check.mjs:67-75`).
pub fn launchable_roster(
    cfg: &Value,
    home: &Path,
    env: &HashMap<String, String>,
) -> Vec<Value> {
    let cached = model_roster(home, cfg, env, None).models;
    let enabled_rows: Vec<Value> = cached
        .into_iter()
        .filter(|m| provider_enabled(cfg, m))
        .collect();
    let collapsed = collapse_roster(&enabled_rows, &cloud_suffix_of(cfg));
    let is_denied = |name: &str| match_denylist(name, cfg).is_some();
    let vis_keys: HashSet<String> = visible_provider_models(&collapsed, is_denied)
        .iter()
        .map(identity_key)
        .collect();
    collapsed
        .into_iter()
        .filter(|m| {
            let model = m.get("model").and_then(Value::as_str).unwrap_or("");
            !is_denied(model) && vis_keys.contains(&identity_key(m))
        })
        .collect()
}

#[derive(Debug, Default)]
pub struct SeatCheckResult {
    pub lines: Vec<String>,
    pub refusals: Vec<SeatRefusal>,
}

/// Port of `seatCheck` (`src/seat-check.mjs:80-95`).
pub fn seat_check(
    plan: &Value,
    cfg: &Value,
    home: &Path,
    env: &HashMap<String, String>,
) -> SeatCheckResult {
    if cfg
        .get("grading")
        .and_then(|g| g.get("enabled"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return SeatCheckResult::default();
    }
    let seated = seated_models(plan);
    if seated.models.is_empty() {
        return SeatCheckResult::default();
    }
    let rows = read_rows(&scores_path(home));
    if rows.is_empty() {
        return SeatCheckResult::default();
    }
    let roster = launchable_roster(cfg, home, env);
    let mut all_models = roster.clone();
    all_models.extend(seated.models.iter().cloned());
    let cost_rows = seat_cost_rows(cfg, home, &all_models);
    let settings = cost_settings(cfg);
    let now = now_ms();
    let seatable = seatable_frontier(
        &seated.seats,
        &rows,
        &cost_rows,
        &roster,
        settings.bands,
        now,
        home,
    );
    let lines = seat_report(
        &seated.models,
        &seatable,
        &rows,
        &cost_rows,
        &roster,
        settings.bands,
        now,
        home,
    );
    let refusals = seat_refusals(&seated.seats, &seatable);
    SeatCheckResult { lines, refusals }
}
