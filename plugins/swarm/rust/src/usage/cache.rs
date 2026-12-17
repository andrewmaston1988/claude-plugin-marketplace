use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

use crate::fsx;
use crate::usage::normalize::normalize_legacy_name;

pub const USAGE_TTL_MS: i64 = 5 * 60_000;

pub fn quota_ttl_ms(cfg: &Value) -> i64 {
    let secs = cfg
        .get("quotaCacheSecs")
        .and_then(Value::as_f64)
        .unwrap_or((USAGE_TTL_MS / 1000) as f64);
    (secs * 1000.0) as i64
}

pub fn usage_cache_path(provider: &str, home: &Path) -> PathBuf {
    let filename = match provider {
        "claude" => "quota-cache.json".to_string(),
        "codex" => "codex-usage.json".to_string(),
        "ollama" => "ollama-usage.json".to_string(),
        other => format!("{other}-usage.json"),
    };
    home.join(filename)
}

pub fn ms_to_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn parse_envelope(raw: Value) -> Option<Map<String, Value>> {
    let obj = raw.as_object()?;
    if !obj.get("fetchedAt").is_some_and(|v| v.as_f64().is_some()) {
        return None;
    }
    if !obj.get("result").is_some_and(Value::is_object) {
        return None;
    }
    Some(obj.clone())
}

fn flatten(envelope: &Map<String, Value>, fallback_provider: &str, provenance: &str) -> Value {
    let fetched_at = envelope
        .get("fetchedAt")
        .and_then(Value::as_f64)
        .unwrap_or(0.0) as i64;
    let last_error = envelope.get("lastError").filter(|v| !v.is_null());
    let last_error_at = envelope.get("lastErrorAt").and_then(Value::as_f64);
    let failed_since = provenance == "stale"
        && last_error.is_some()
        && last_error_at.unwrap_or(0.0) >= fetched_at as f64;

    let mut out = envelope
        .get("result")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();

    let raw_prov = out
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or(fallback_provider);
    out.insert(
        "provider".into(),
        Value::String(normalize_legacy_name(raw_prov)),
    );
    out.insert("provenance".into(), Value::String(provenance.to_string()));
    out.insert("fetchedAt".into(), Value::from(fetched_at));
    out.insert("asOf".into(), Value::String(ms_to_iso(fetched_at)));

    if let Some(err) = last_error {
        out.insert("lastError".into(), err.clone());
        out.insert(
            "lastErrorAt".into(),
            envelope
                .get("lastErrorAt")
                .cloned()
                .unwrap_or(Value::Null),
        );
    }
    if let Some(ra) = envelope.get("retryAfter").filter(|v| !v.is_null()) {
        out.insert("retryAfter".into(), ra.clone());
    }
    if failed_since && out.get("reason").is_none_or(Value::is_null) {
        if let Some(err) = last_error {
            out.insert("reason".into(), err.clone());
        }
    }
    Value::Object(out)
}

pub fn cached_reading(provider: &str, home: &Path, ttl_ms: i64, now: i64) -> Option<Value> {
    let path = usage_cache_path(provider, home);
    let raw = fsx::read_json(&path)?;
    let env = parse_envelope(raw)?;
    let fetched_at = env.get("fetchedAt").and_then(Value::as_f64)? as i64;
    let provenance = if now - fetched_at < ttl_ms {
        "cached"
    } else {
        "stale"
    };
    Some(flatten(&env, provider, provenance))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn cached_reading_respects_ttl_and_stale_reason() {
        let dir = std::env::temp_dir().join(format!("swarm-ucache-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let now = 1_700_000_000_000i64;
        let fresh_env = json!({
            "fetchedAt": now - 10_000,
            "result": { "provider": "anthropic", "limits": [] }
        });
        fs::write(usage_cache_path("claude", &dir), fresh_env.to_string()).unwrap();
        let r = cached_reading("claude", &dir, USAGE_TTL_MS, now).unwrap();
        assert_eq!(r["provider"], "claude");
        assert_eq!(r["provenance"], "cached");

        let stale_env = json!({
            "fetchedAt": now - 600_000,
            "lastError": "expired-cookie",
            "lastErrorAt": now - 1000,
            "result": { "state": "ok" }
        });
        fs::write(usage_cache_path("ollama", &dir), stale_env.to_string()).unwrap();
        let r2 = cached_reading("ollama", &dir, USAGE_TTL_MS, now).unwrap();
        assert_eq!(r2["provenance"], "stale");
        assert_eq!(r2["reason"], "expired-cookie");
        let _ = fs::remove_dir_all(&dir);
    }
}
