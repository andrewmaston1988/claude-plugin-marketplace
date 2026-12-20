pub mod cache;
pub mod normalize;
pub mod render;

use serde_json::Value;
use std::path::Path;

use crate::markers::now_ms;
use crate::providers::enabled_provider_ids;
use cache::{USAGE_TTL_MS, cached_reading, quota_ttl_ms};
pub use normalize::UsageSnapshot;
use normalize::{
    antigravity_exhausted, none_snapshot, normalize_antigravity, normalize_claude,
    normalize_codex, normalize_ollama,
};

fn ollama_cloud_config<'a>(cfg: &'a Value) -> Option<&'a Value> {
    cfg.get("providers")
        .and_then(|p| p.get("ollama"))
        .and_then(|o| o.get("cloud"))
        .and_then(|c| c.get("ollama"))
        .or_else(|| {
            cfg.get("provider")
                .and_then(|p| p.get("cloud"))
                .and_then(|c| c.get("ollama"))
        })
}

fn read_claude_cached(cfg: &Value, home: &Path, now: i64) -> UsageSnapshot {
    let ttl = quota_ttl_ms(cfg);
    let Some(reading) = cached_reading("claude", home, ttl, now) else {
        return none_snapshot("claude", "claude-oauth-usage");
    };
    let has_limits = reading
        .get("limits")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty());
    if !has_limits || reading.get("provenance").and_then(Value::as_str) == Some("stale") {
        return none_snapshot("claude", "claude-oauth-usage");
    }
    let fetched = reading.get("fetchedAt").and_then(Value::as_i64);
    let as_of = reading.get("asOf").and_then(Value::as_str).map(str::to_string);
    normalize_claude(&reading, "cache", as_of, fetched, None, None)
}

pub fn read_ollama_cached(cfg: &Value, home: &Path, now: i64) -> Option<UsageSnapshot> {
    let cloud = ollama_cloud_config(cfg);
    if cloud.and_then(|c| c.get("enabled")).and_then(Value::as_bool) != Some(true) {
        return Some(none_snapshot("ollama", "ollama-settings"));
    }
    let Some(mut reading) = cached_reading("ollama", home, USAGE_TTL_MS, now) else {
        return Some(none_snapshot("ollama", "ollama-settings"));
    };
    if let Some(obj) = reading.as_object_mut() {
        let is_stale = obj.get("provenance").and_then(Value::as_str) == Some("stale");
        let reason = if is_stale {
            obj.get("lastError").cloned().unwrap_or(Value::Null)
        } else {
            Value::Null
        };
        obj.insert("reason".into(), reason);
        if let Some(fetched) = obj.get("fetchedAt").cloned() {
            obj.insert("lastSeen".into(), fetched);
        }
        let cookie = cloud
            .and_then(|c| c.get("cookiePath"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| home.join("ollama-cookie.json").to_string_lossy().into_owned());
        obj.insert("cookiePath".into(), Value::String(cookie));
    }
    Some(normalize_ollama(&reading))
}

fn read_codex_cached(home: &Path, now: i64) -> Option<UsageSnapshot> {
    let reading = cached_reading("codex", home, USAGE_TTL_MS, now)?;
    if reading.get("provider").and_then(Value::as_str) != Some("codex")
        || !reading.get("buckets").is_some_and(Value::is_array)
    {
        return None;
    }
    Some(normalize_codex(&reading))
}

fn read_antigravity_cached(home: &Path, now: i64) -> Option<UsageSnapshot> {
    let mut reading = cached_reading("antigravity", home, USAGE_TTL_MS, now)?;
    if reading.get("provenance").and_then(Value::as_str) != Some("none") {
        if let Some(buckets) = reading.get("buckets").and_then(Value::as_array) {
            let ex = antigravity_exhausted(buckets, now);
            if let Some(obj) = reading.as_object_mut() {
                obj.insert("exhausted".into(), Value::Bool(ex));
            }
        }
    }
    Some(normalize_antigravity(&reading, now))
}

/// Cache-only usage read across all enabled providers in registry order.
/// Never fetches, never spawns a subprocess, never throws.
pub fn read_cached_usage(cfg: &Value, home: &Path, now_override: Option<i64>) -> Vec<UsageSnapshot> {
    let now = now_override.unwrap_or_else(now_ms);
    let mut out = Vec::new();
    for id in enabled_provider_ids(cfg) {
        match id.as_str() {
            "claude" => out.push(read_claude_cached(cfg, home, now)),
            "ollama" => {
                if let Some(snap) = read_ollama_cached(cfg, home, now) {
                    out.push(snap);
                }
            }
            "codex" => {
                if let Some(snap) = read_codex_cached(home, now) {
                    out.push(snap);
                } else {
                    out.push(none_snapshot("codex", "codex-app-server"));
                }
            }
            "cursor" => {
                if let Some(cached) = cached_reading("cursor", home, USAGE_TTL_MS, now) {
                    let prov = cached
                        .get("provenance")
                        .and_then(Value::as_str)
                        .unwrap_or("cached");
                    out.push(crate::cli::usage_providers::cursor_snapshot_from_cached(
                        &cached, prov,
                    ));
                } else {
                    out.push(none_snapshot("cursor", "cursor-dashboard"));
                }
            }
            "antigravity" => {
                if let Some(snap) = read_antigravity_cached(home, now) {
                    out.push(snap);
                } else {
                    out.push(none_snapshot("antigravity", "antigravity-usage"));
                }
            }
            _ => {}
        }
    }
    out
}
