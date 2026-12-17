use serde_json::{Map, Value};
use std::collections::HashSet;

use crate::roots::{is_under_root, normalize_for_compare};

pub struct AllowedRootsResult {
    pub roots: Option<Vec<String>>,
    pub denied_by: String,
}

pub fn provider_config<'a>(config: &'a Value, id: &str) -> &'a Map<String, Value> {
    static EMPTY: std::sync::OnceLock<Map<String, Value>> = std::sync::OnceLock::new();
    let empty = EMPTY.get_or_init(Map::new);
    let Some(obj) = config.as_object() else {
        return empty;
    };
    if let Some(canonical) = obj
        .get("providers")
        .and_then(Value::as_object)
        .and_then(|p| p.get(id))
        .and_then(Value::as_object)
    {
        return canonical;
    }
    if id == "ollama" {
        if let Some(p) = obj.get("provider").and_then(Value::as_object) {
            return p;
        }
    }
    if id == "codex" {
        if let Some(c) = obj.get("codex").and_then(Value::as_object) {
            return c;
        }
        let has_other = obj.contains_key("providers")
            || obj.contains_key("provider")
            || obj.contains_key("codex");
        let looks_codex = obj.contains_key("path")
            || obj.contains_key("sandbox")
            || obj.contains_key("appServerArgs");
        if !has_other && looks_codex {
            return obj;
        }
    }
    empty
}

pub fn allowed_roots_for(config: &Value, id: &str) -> AllowedRootsResult {
    let top: Option<Vec<String>> = config
        .get("allowedRoots")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        });
    let own: Option<Vec<String>> = provider_config(config, id)
        .get("allowedRoots")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        });
    let top_label = "allowedRoots".to_string();
    let has_canonical = config
        .get("providers")
        .and_then(Value::as_object)
        .is_some_and(|p| p.contains_key(id));
    let own_label = if has_canonical {
        format!("providers.{id}.allowedRoots")
    } else {
        "provider.allowedRoots".to_string()
    };
    match (own, top) {
        (None, None) => AllowedRootsResult {
            roots: None,
            denied_by: own_label,
        },
        (None, Some(t)) => AllowedRootsResult {
            roots: Some(t),
            denied_by: top_label,
        },
        (Some(o), None) => AllowedRootsResult {
            roots: Some(o),
            denied_by: own_label,
        },
        (Some(o), Some(t)) => {
            let denied_by = if binds_at_top_level(&o, &t) {
                top_label
            } else {
                own_label
            };
            AllowedRootsResult {
                roots: Some(intersect_roots(&o, &t)),
                denied_by,
            }
        }
    }
}

fn intersect_roots(own: &[String], top: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for a in own {
        for b in top {
            let kept = if is_under_root(a, b) {
                Some(a)
            } else if is_under_root(b, a) {
                Some(b)
            } else {
                None
            };
            if let Some(k) = kept {
                if seen.insert(normalize_for_compare(k)) {
                    out.push(k.clone());
                }
            }
        }
    }
    out
}

fn binds_at_top_level(own: &[String], top: &[String]) -> bool {
    if own.iter().all(|r| top.iter().any(|t| is_under_root(r, t))) {
        return false;
    }
    top.iter().all(|r| own.iter().any(|o| is_under_root(r, o)))
}

/// Non-claude provider ids that can own roots in `workflow-nudge.mjs:32-35`.
pub fn provider_ids(config: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(p) = config.get("providers").and_then(Value::as_object) {
        for k in p.keys() {
            if k != "claude" && seen.insert(k.clone()) {
                out.push(k.clone());
            }
        }
    }
    for id in ["ollama", "codex"] {
        if seen.insert(id.to_string()) {
            out.push(id.to_string());
        }
    }
    out
}

pub fn enabled_provider_ids(config: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    for default_id in ["claude", "ollama", "codex"] {
        seen.insert(default_id.to_string());
        let p = provider_config(config, default_id);
        let default_on = default_id != "codex";
        let on = p.get("enabled").and_then(Value::as_bool).unwrap_or(default_on);
        if on {
            ids.push(default_id.to_string());
        }
    }
    if let Some(map) = config.get("providers").and_then(Value::as_object) {
        for (k, v) in map {
            if seen.insert(k.clone()) {
                if v.get("enabled").and_then(Value::as_bool).unwrap_or(true) {
                    ids.push(k.clone());
                }
            }
        }
    }
    ids
}
