use std::cmp::Ordering;

use serde_json::Value;

use crate::contracts::identity_of;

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
    let ident = identity_of(value);
    let model = ident.model.unwrap_or_default();
    if ident.explicit {
        if let Some(p) = ident.provider {
            if !p.is_empty() {
                return format!("{p}/{model}");
            }
        }
    }
    model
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
