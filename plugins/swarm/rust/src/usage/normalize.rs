use serde::Serialize;
use serde_json::Value;
use ts_rs::TS;

use crate::markers::{ms_to_iso, parse_iso_ms};

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageLimit {
    pub kind: String,
    pub percent: f64,
    pub resets_at: Option<String>,
    pub scope: Option<String>,
    pub window: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub provider: String,
    pub state: String,
    pub provenance: String,
    pub reason: Option<String>,
    #[ts(type = "number | null")]
    pub retry_after: Option<i64>,
    #[ts(type = "number | null")]
    pub fetched_at: Option<i64>,
    #[ts(type = "number | null")]
    pub last_seen: Option<i64>,
    pub cookie_path: Option<String>,
    pub refresh: Option<String>,
    pub limits: Vec<UsageLimit>,
}

pub fn normalize_legacy_name(value: &str) -> String {
    match value.to_ascii_lowercase().as_str() {
        "anthropic" => "claude".to_string(),
        "anthropic-rate-card" => "claude-rate-card".to_string(),
        _ => value.to_string(),
    }
}

pub fn none_snapshot(provider: &str, _source: &str) -> UsageSnapshot {
    UsageSnapshot {
        provider: provider.to_string(),
        state: "unknown".to_string(),
        provenance: "none".to_string(),
        reason: None,
        retry_after: None,
        fetched_at: None,
        last_seen: None,
        cookie_path: None,
        refresh: None,
        limits: Vec::new(),
    }
}

fn opt_str(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn opt_i64(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_f64).map(|n| n as i64)
}

pub fn normalize_claude(
    parsed: &Value,
    provenance: &str,
    _as_of: Option<String>,
    fetched_at: Option<i64>,
    reason: Option<String>,
    retry_after: Option<i64>,
) -> UsageSnapshot {
    let Some(arr) = parsed.get("limits").and_then(Value::as_array) else {
        return none_snapshot("claude", "claude-oauth-usage");
    };
    if arr.is_empty() {
        return none_snapshot("claude", "claude-oauth-usage");
    }
    let limits: Vec<UsageLimit> = arr
        .iter()
        .filter_map(|l| {
            let percent = l.get("percent").and_then(Value::as_f64)?;
            Some(UsageLimit {
                kind: opt_str(l, "kind").unwrap_or_default(),
                percent,
                resets_at: opt_str(l, "resetsAt"),
                scope: opt_str(l, "scope"),
                window: None,
            })
        })
        .collect();
    if limits.is_empty() {
        return none_snapshot("claude", "claude-oauth-usage");
    }
    let exhausted = parsed.get("exhausted").and_then(Value::as_bool) == Some(true);
    UsageSnapshot {
        provider: "claude".to_string(),
        state: if exhausted { "exhausted" } else { "ok" }.to_string(),
        provenance: provenance.to_string(),
        reason,
        retry_after,
        fetched_at,
        last_seen: None,
        cookie_path: None,
        refresh: None,
        limits,
    }
}

pub fn normalize_ollama(reading: &Value) -> UsageSnapshot {
    let state = opt_str(reading, "state").unwrap_or_else(|| "unknown".to_string());
    if state == "unknown" {
        return none_snapshot("ollama", "ollama-settings");
    }
    let mut limits = Vec::new();
    if let Some(pct) = reading.get("sessionPctUsed").and_then(Value::as_f64) {
        limits.push(UsageLimit {
            kind: "session".to_string(),
            percent: pct,
            resets_at: opt_str(reading, "sessionResetsAt"),
            scope: None,
            window: None,
        });
    }
    if let Some(pct) = reading.get("weeklyPctUsed").and_then(Value::as_f64) {
        limits.push(UsageLimit {
            kind: "weekly".to_string(),
            percent: pct,
            resets_at: opt_str(reading, "resetsAt").or_else(|| opt_str(reading, "weeklyResetsAt")),
            scope: None,
            window: None,
        });
    }
    UsageSnapshot {
        provider: "ollama".to_string(),
        state,
        provenance: opt_str(reading, "provenance").unwrap_or_else(|| "live".to_string()),
        reason: opt_str(reading, "reason"),
        retry_after: opt_i64(reading, "retryAfter"),
        fetched_at: opt_i64(reading, "fetchedAt"),
        last_seen: opt_i64(reading, "lastSeen"),
        cookie_path: opt_str(reading, "cookiePath"),
        refresh: None,
        limits,
    }
}

fn to_instant(value: Option<&Value>) -> Option<String> {
    let v = value?;
    if let Some(n) = v.as_f64() {
        if !n.is_finite() {
            return None;
        }
        let ms = if n < 1e11 { n * 1000.0 } else { n } as i64;
        return Some(ms_to_iso(ms));
    }
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

fn window_label(mins: f64) -> Option<String> {
    if !mins.is_finite() || mins <= 0.0 {
        return None;
    }
    let m = mins as i64;
    if m as f64 == mins {
        if m % 1440 == 0 {
            return Some(format!("{}d", m / 1440));
        }
        if m % 60 == 0 {
            return Some(format!("{}h", m / 60));
        }
        return Some(format!("{m}m"));
    }
    Some(format!("{mins}m"))
}

pub fn codex_limit_buckets(buckets: &[Value]) -> Vec<UsageLimit> {
    let mut limits = Vec::new();
    for bucket in buckets {
        if bucket.get("kind").and_then(Value::as_str) != Some("rate-limit") {
            continue;
        }
        let id = opt_str(bucket, "limitId").unwrap_or_else(|| "limit".to_string());
        let mut entries: Vec<&Value> = Vec::new();
        for slot in ["primary", "secondary"] {
            if let Some(obj) = bucket.get(slot).filter(|v| v.is_object()) {
                entries.push(obj);
            }
        }
        if entries.is_empty() {
            entries.push(bucket);
        }
        for value in entries {
            let Some(percent) = value
                .get("usedPercent")
                .or_else(|| value.get("used_percent"))
                .or_else(|| value.get("percent"))
                .and_then(Value::as_f64)
            else {
                continue;
            };
            let mins = value
                .get("windowDurationMins")
                .or_else(|| value.get("window_duration_mins"))
                .and_then(Value::as_f64);
            let named = match mins {
                Some(300.0) => Some("session"),
                Some(10080.0) => Some("weekly"),
                _ => None,
            };
            let resets = to_instant(value.get("resetsAt").or_else(|| value.get("resets_at")));
            limits.push(UsageLimit {
                kind: named.unwrap_or(&id).to_string(),
                percent,
                resets_at: resets,
                scope: Some(id.clone()),
                window: if named.is_some() {
                    None
                } else {
                    mins.and_then(window_label)
                },
            });
        }
    }
    limits
}

pub fn normalize_codex(reading: &Value) -> UsageSnapshot {
    let buckets = reading
        .get("buckets")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let limits = codex_limit_buckets(buckets);
    let exhausted = limits.iter().any(|l| l.percent >= 100.0);
    let state = if exhausted {
        "exhausted"
    } else if !limits.is_empty() {
        "ok"
    } else {
        "unknown"
    };
    UsageSnapshot {
        provider: "codex".to_string(),
        state: state.to_string(),
        provenance: opt_str(reading, "provenance").unwrap_or_else(|| "none".to_string()),
        reason: opt_str(reading, "reason"),
        retry_after: opt_i64(reading, "retryAfter"),
        fetched_at: opt_i64(reading, "fetchedAt"),
        last_seen: None,
        cookie_path: None,
        refresh: None,
        limits,
    }
}

pub fn antigravity_exhausted(buckets: &[Value], now: i64) -> bool {
    for b in buckets {
        let kind = b.get("kind").and_then(Value::as_str);
        if !matches!(kind, Some("session" | "weekly")) {
            continue;
        }
        if let Some(reset_ms) = b
            .get("resetsAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_ms)
        {
            if reset_ms <= now {
                continue;
            }
        }
        let ex = if let Some(rem) = b.get("remainingFraction").and_then(Value::as_f64) {
            rem <= 0.0
        } else {
            b.get("percent")
                .and_then(Value::as_f64)
                .is_some_and(|p| p >= 100.0)
        };
        if ex {
            return true;
        }
    }
    false
}

pub fn normalize_antigravity(reading: &Value, now: i64) -> UsageSnapshot {
    let buckets = reading
        .get("buckets")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut limits = Vec::new();
    for b in buckets {
        let Some(kind) = b.get("kind").and_then(Value::as_str) else {
            continue;
        };
        if !matches!(kind, "session" | "weekly") {
            continue;
        }
        let Some(pct) = b.get("percent").and_then(Value::as_f64) else {
            continue;
        };
        if !pct.is_finite() {
            continue;
        }
        let resets_at = b
            .get("resetsAt")
            .and_then(Value::as_str)
            .and_then(parse_iso_ms)
            .filter(|&ms| ms > 0)
            .map(ms_to_iso);
        let scope = opt_str(b, "scope").unwrap_or_else(|| "gemini".to_string());
        limits.push(UsageLimit {
            kind: kind.to_string(),
            percent: pct.round(),
            resets_at,
            scope: Some(scope),
            window: None,
        });
    }
    let unavailable_reason = buckets
        .iter()
        .find(|b| b.get("kind").and_then(Value::as_str) == Some("unavailable"))
        .and_then(|b| opt_str(b, "reason"));
    let exhausted = antigravity_exhausted(buckets, now);
    let state = if exhausted {
        "exhausted"
    } else if !limits.is_empty() {
        "ok"
    } else {
        "unknown"
    };
    UsageSnapshot {
        provider: "antigravity".to_string(),
        state: state.to_string(),
        provenance: opt_str(reading, "provenance").unwrap_or_else(|| "none".to_string()),
        reason: opt_str(reading, "reason").or(unavailable_reason),
        retry_after: opt_i64(reading, "retryAfter"),
        fetched_at: opt_i64(reading, "fetchedAt"),
        last_seen: None,
        cookie_path: None,
        refresh: None,
        limits,
    }
}
