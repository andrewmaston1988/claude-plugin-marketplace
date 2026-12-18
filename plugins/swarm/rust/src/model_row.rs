use serde_json::Value;

use crate::models::declared_efforts;

pub fn fmt_params(n: u64) -> String {
    if n >= 1_000_000_000_000 {
        format!("{:.1}T", n as f64 / 1e12)
    } else {
        format!("{}B", (n as f64 / 1e9).round() as u64)
    }
}

pub fn fmt_ctx(n: u64) -> String {
    if n >= 1_000_000 {
        format!("{:.1}M ctx", n as f64 / 1e6)
    } else {
        format!("{}k ctx", (n as f64 / 1e3).round() as u64)
    }
}

/// Port of `modelLine` (`src/model-row.mjs:13-19`).
pub fn model_line(m: &Value) -> String {
    let name = m
        .get("displayModel")
        .or_else(|| m.get("model"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let line = match m
        .get("description")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        Some(desc) => format!("{name} — {desc}"),
        None => name.to_string(),
    };
    let params = m.get("parameterCount").and_then(Value::as_u64).unwrap_or(0);
    let ctx = m.get("contextLength").and_then(Value::as_u64).unwrap_or(0);
    if params == 0 && ctx == 0 {
        return line;
    }
    let size = if params > 0 {
        fmt_params(params)
    } else {
        "size unreported".to_string()
    };
    let mut parts = vec![size];
    if ctx > 0 {
        parts.push(fmt_ctx(ctx));
    }
    format!("{line} ({})", parts.join(", "))
}

/// Port of `effortsCell` (`src/model-row.mjs:25-35`).
pub fn efforts_cell(row: &Value, cache: &[Value]) -> String {
    let model = row.get("model").and_then(Value::as_str).unwrap_or("");
    let provider = row.get("provider").and_then(Value::as_str).unwrap_or("");
    if let Some(dec) = declared_efforts(model, provider, cache) {
        if !dec.efforts.is_empty() {
            let joined = dec.efforts.join("/");
            return match dec.default_effort {
                Some(def) => format!("{joined} (default {def})"),
                None => joined,
            };
        }
        if let Some(def) = dec.default_effort {
            return format!("default {def}");
        }
    }
    let looked = cache
        .iter()
        .any(|c| c.get("model").and_then(Value::as_str) == Some(model));
    if looked {
        "declares none".to_string()
    } else {
        "unknown".to_string()
    }
}
