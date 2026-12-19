use std::collections::{HashMap, HashSet};

use serde_json::{Value, json};

use crate::discovery::{collapse_families, visible_models};
pub use crate::scores::aggregate::PROVISIONAL_N;

pub fn supersession_key(provider: &str, model: &str) -> String {
    serde_json::to_string(&json!([provider, model])).unwrap_or_default()
}

pub fn is_ready(n: u64) -> bool {
    n >= PROVISIONAL_N
}

pub struct SupersessionReading {
    pub superseded: HashMap<String, String>,
    pub pending: HashMap<String, String>,
}

pub fn supersession_reading(
    rows: &[Value],
    provider_key: impl Fn(&Value) -> String,
    is_denylisted: impl Fn(&str) -> bool,
    cloud_suffix: &str,
    ready: impl Fn(&str, &str) -> bool,
    shown: impl Fn(&str, &str) -> bool,
) -> SupersessionReading {
    let mut family_names: HashMap<String, Vec<String>> = HashMap::new();
    let mut seen_per_provider: HashMap<String, HashSet<String>> = HashMap::new();
    for row in rows {
        let Some(model) = row.get("model").and_then(Value::as_str) else {
            continue;
        };
        let provider = provider_key(row);
        let set = seen_per_provider.entry(provider.clone()).or_default();
        if set.insert(model.to_string()) {
            family_names
                .entry(provider)
                .or_default()
                .push(model.to_string());
        }
    }
    let mut superseded = HashMap::new();
    let mut pending = HashMap::new();
    for (provider, names) in family_names {
        let suffix = if provider == "ollama" {
            cloud_suffix
        } else {
            ""
        };
        let families = collapse_families(&names, suffix);
        let visible: HashSet<String> = visible_models(&families, &is_denylisted)
            .into_iter()
            .collect();
        let next: HashMap<&str, Option<&str>> = families
            .iter()
            .map(|r| (r.model.as_str(), r.superseded_by.as_deref()))
            .collect();
        let replaced = |model: &str| -> bool {
            let mut seen = HashSet::new();
            seen.insert(model);
            let mut cur = next.get(model).copied().flatten();
            while let Some(s) = cur {
                if !seen.insert(s) {
                    break;
                }
                if !is_denylisted(s) && ready(&provider, s) && shown(&provider, s) {
                    return true;
                }
                cur = next.get(s).copied().flatten();
            }
            false
        };
        for row in &families {
            let Some(by) = &row.superseded_by else {
                continue;
            };
            if visible.contains(&row.model) {
                continue;
            }
            let key = supersession_key(&provider, &row.model);
            if replaced(&row.model) {
                superseded.insert(key, by.clone());
            } else {
                pending.insert(key, by.clone());
            }
        }
    }
    SupersessionReading {
        superseded,
        pending,
    }
}

pub fn ready_map(cells: &[Value], provider_of: impl Fn(&Value) -> String) -> HashMap<String, u64> {
    let mut map = HashMap::new();
    for cell in cells {
        if let Some(model) = cell.get("model").and_then(Value::as_str) {
            let n = cell.get("n").and_then(Value::as_u64).unwrap_or(0);
            map.insert(supersession_key(&provider_of(cell), model), n);
        }
    }
    map
}

pub fn ranked_hiding(
    overall_cells: &[Value],
    provider_of: impl Fn(&Value) -> String,
    cloud_suffix: &str,
    aspect_cells: Option<&[Value]>,
) -> SupersessionReading {
    let overall_n = ready_map(overall_cells, &provider_of);
    let here_n = aspect_cells.map(|ac| ready_map(ac, &provider_of));
    supersession_reading(
        overall_cells,
        &provider_of,
        |_| false,
        cloud_suffix,
        |p, m| is_ready(overall_n.get(&supersession_key(p, m)).copied().unwrap_or(0)),
        |p, m| match &here_n {
            Some(map) => map.get(&supersession_key(p, m)).copied().unwrap_or(0) > 0,
            None => true,
        },
    )
}

pub fn successor_pitch(elder: Option<&str>, rank: Option<usize>, verdicts: &[&str], n: u64) -> String {
    let Some(elder) = elder else {
        return format!("needs grades, n={n}");
    };
    let mut claims: Vec<String> = verdicts
        .iter()
        .filter(|s| !s.is_empty())
        .map(|s| (*s).to_string())
        .collect();
    if claims.is_empty() {
        return format!("needs grades — newer generation of {elder}");
    }
    if let Some(r) = rank {
        claims.insert(0, format!("#{r} overall"));
    }
    format!(
        "needs grades — newer generation of {elder} ({})",
        claims.join(", ")
    )
}
