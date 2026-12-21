use serde_json::{Value, json};
use std::env;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::cli::usage_live::{
    http_request_sync, load_cookie_value, read_cached_or_none, save_secret_file,
};
use crate::error::Error;
use crate::fsx::write_json_atomic;
use crate::markers::{ms_to_iso, now_ms, parse_iso_ms};
use crate::usage::cache::{USAGE_TTL_MS, cached_reading, usage_cache_path};
use crate::usage::normalize::{UsageLimit, UsageSnapshot, none_snapshot, normalize_antigravity};

const CURSOR_API_BASE: &str = "https://grok.com/dashboard/api/dashboard";

pub fn cursor_csrf_of(cookie: &str) -> Option<String> {
    for part in cookie.split(';') {
        let trimmed = part.trim();
        if let Some(val) = trimmed.strip_prefix("cursor-csrf-token=") {
            let v = val.trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

pub fn save_cursor_cookie(path: &Path, value: &str) -> Result<(), Error> {
    let trimmed = value.trim();
    let stripped = trimmed
        .strip_prefix("cookie:")
        .or_else(|| trimmed.strip_prefix("Cookie:"))
        .unwrap_or(trimmed)
        .trim();
    if cursor_csrf_of(stripped).is_none() {
        return Err(Error::with_code(
            "Cookie must contain a non-empty cursor-csrf-token cookie.",
            1,
        ));
    }
    save_secret_file(path, &format!("{stripped}\n"))
}

pub fn cursor_cookie_path(state_dir: &Path) -> PathBuf {
    env::var_os("SWARM_CURSOR_COOKIE")
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("cursor-cookie.txt"))
}

pub fn parse_cursor_current_period(raw: &Value) -> Option<(f64, String)> {
    let pct = raw
        .get("planUsage")
        .and_then(|p| p.get("totalPercentUsed"))
        .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok()))?;
    let end_ms = raw
        .get("billingCycleEnd")
        .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok()))?;
    if !pct.is_finite() || !end_ms.is_finite() {
        return None;
    }
    Some((pct.clamp(0.0, 100.0), ms_to_iso(end_ms as i64)))
}

pub fn cursor_snapshot_from_cached(cached: &Value, provenance: &str) -> UsageSnapshot {
    let pct_opt = cached
        .get("pctUsed")
        .and_then(Value::as_f64)
        .or_else(|| {
            cached
                .get("pool")
                .and_then(|p| p.get("percentUsed"))
                .and_then(Value::as_f64)
        });
    let Some(pct) = pct_opt else {
        return none_snapshot("cursor", "cursor-dashboard");
    };
    let resets_at = cached
        .get("resetsAt")
        .and_then(Value::as_str)
        .or_else(|| cached.get("pool").and_then(|p| p.get("resetAt")).and_then(Value::as_str))
        .map(str::to_string);
    let mut snap = none_snapshot("cursor", "cursor-dashboard");
    snap.state = if pct >= 100.0 { "exhausted" } else { "ok" }.to_string();
    snap.provenance = provenance.to_string();
    snap.fetched_at = cached.get("fetchedAt").and_then(Value::as_i64);
    snap.limits.push(UsageLimit {
        kind: "weekly".to_string(),
        percent: pct,
        resets_at,
        scope: Some("account-wide".to_string()),
        window: None,
    });
    snap
}

pub fn fetch_cursor_live(cfg: &Value, state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    if let Some(cached) = cached_reading("cursor", state_dir, USAGE_TTL_MS, now) {
        if cached.get("provenance").and_then(Value::as_str) == Some("cached") {
            return cursor_snapshot_from_cached(&cached, "cached");
        }
    }
    let cookie_path = cursor_cookie_path(state_dir);
    let Some(cookie) = load_cookie_value(&cookie_path) else {
        let mut snap = none_snapshot("cursor", "cursor-dashboard");
        snap.reason = Some("no-cookie".to_string());
        snap.cookie_path = Some(cookie_path.to_string_lossy().into_owned());
        return snap;
    };
    let Some(csrf) = cursor_csrf_of(&cookie) else {
        let mut snap = none_snapshot("cursor", "cursor-dashboard");
        snap.reason = Some("no-csrf-token".to_string());
        snap.cookie_path = Some(cookie_path.to_string_lossy().into_owned());
        return snap;
    };
    let headers = vec![
        ("cookie".to_string(), cookie),
        ("user-agent".to_string(), "Mozilla/5.0".to_string()),
        ("origin".to_string(), "https://grok.com".to_string()),
        ("referer".to_string(), "https://grok.com/dashboard/usage".to_string()),
        ("content-type".to_string(), "application/json".to_string()),
        ("x-csrf-token".to_string(), csrf),
    ];
    let url = format!("{CURSOR_API_BASE}/get-current-period-usage");
    let Some((status, body)) = http_request_sync(
        reqwest::Method::POST,
        &url,
        &headers,
        Some(b"{}".to_vec()),
        Duration::from_secs(5),
    ) else {
        return read_cached_or_none("cursor", cfg, state_dir, now);
    };
    if status == 401 || status == 403 {
        let mut snap = none_snapshot("cursor", "cursor-dashboard");
        snap.reason = Some("expired-cookie".to_string());
        snap.cookie_path = Some(cookie_path.to_string_lossy().into_owned());
        return snap;
    }
    if status == 200 {
        if let Ok(raw) = serde_json::from_slice::<Value>(&body) {
            if let Some((pct, resets_at)) = parse_cursor_current_period(&raw) {
                let result = json!({
                    "provider": "cursor",
                    "pctUsed": pct,
                    "resetsAt": resets_at,
                    "fetchedAt": now,
                });
                let _ = write_json_atomic(
                    &usage_cache_path("cursor", state_dir),
                    &json!({ "fetchedAt": now, "result": result }),
                );
                return cursor_snapshot_from_cached(&result, "live");
            }
            let mut snap = none_snapshot("cursor", "cursor-dashboard");
            snap.reason = Some("unparseable".to_string());
            return snap;
        }
    }
    read_cached_or_none("cursor", cfg, state_dir, now)
}

/// Parse `agy usage --json` Gemini quota buckets.
pub fn parse_antigravity_usage(raw: &Value, now: i64) -> Option<Value> {
    let groups = raw
        .get("command")
        .and_then(|c| c.get("data"))
        .and_then(|d| d.get("groups"))
        .and_then(Value::as_array)?;
    let mut buckets = Vec::new();
    for g in groups {
        let Some(arr) = g.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for b in arr {
            let kind = match b.get("id").and_then(Value::as_str) {
                Some("gemini-5h") => "session",
                Some("gemini-weekly") => "weekly",
                _ => continue,
            };
            let Some(frac) = b.get("remaining_fraction").and_then(Value::as_f64) else {
                continue;
            };
            if !frac.is_finite() {
                continue;
            }
            let pct = ((1.0 - frac.clamp(0.0, 1.0)) * 100.0).round();
            let resets_at = b
                .get("reset_time")
                .and_then(Value::as_str)
                .and_then(parse_iso_ms)
                .filter(|&ms| ms > 0)
                .map(ms_to_iso);
            buckets.push(json!({
                "id": b.get("id").and_then(Value::as_str).unwrap_or(""),
                "kind": kind,
                "percent": pct,
                "remainingFraction": frac,
                "resetsAt": resets_at,
                "scope": "gemini",
            }));
        }
    }
    if buckets.is_empty() {
        return None;
    }
    Some(json!({
        "provider": "antigravity",
        "buckets": buckets,
        "provenance": "live",
        "fetchedAt": now,
    }))
}

pub fn fetch_antigravity_live(cfg: &Value, state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    if let Some(cached) = cached_reading("antigravity", state_dir, USAGE_TTL_MS, now) {
        if cached.get("provenance").and_then(Value::as_str) == Some("cached") {
            return normalize_antigravity(&cached, now);
        }
    }
    let exe = cfg
        .get("providers")
        .and_then(|p| p.get("antigravity"))
        .and_then(|a| a.get("path"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("agy");
    let mut child = match Command::new(exe)
        .args(["usage", "--json"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    {
        Ok(c) => c,
        Err(_) => return read_cached_or_none("antigravity", cfg, state_dir, now),
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(50)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let Some(st) = status else {
        return read_cached_or_none("antigravity", cfg, state_dir, now);
    };
    if !st.success() {
        return read_cached_or_none("antigravity", cfg, state_dir, now);
    }
    let mut stdout = Vec::new();
    if let Some(pipe) = child.stdout.take() {
        use std::io::Read;
        let _ = pipe.take(4 * 1024 * 1024).read_to_end(&mut stdout);
    }
    let Ok(raw) = serde_json::from_slice::<Value>(&stdout) else {
        return read_cached_or_none("antigravity", cfg, state_dir, now);
    };
    let Some(parsed) = parse_antigravity_usage(&raw, now) else {
        return read_cached_or_none("antigravity", cfg, state_dir, now);
    };
    let _ = write_json_atomic(
        &usage_cache_path("antigravity", state_dir),
        &json!({ "fetchedAt": now, "result": parsed }),
    );
    normalize_antigravity(&parsed, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn cursor_current_period_preserves_float_precision_and_cookie_validation() {
        let raw = json!({
            "planUsage": { "totalPercentUsed": 42.75 },
            "billingCycleEnd": 1_800_000_000_000_u64
        });
        let (pct, resets) = parse_cursor_current_period(&raw).expect("parsed cursor period");
        assert!((pct - 42.75).abs() < 1e-9, "got {pct}");
        assert!(resets.contains("2027-"));

        let tmp = swarm_temp_dir("cursor-cookie-").unwrap();
        let cpath = tmp.join("cursor-cookie.txt");
        assert!(save_cursor_cookie(&cpath, "other=1").is_err());
        assert!(!cpath.exists());

        save_cursor_cookie(&cpath, "Cookie: cursor-csrf-token=abc123; sid=xyz").unwrap();
        assert_eq!(fs::read_to_string(&cpath).unwrap().trim(), "cursor-csrf-token=abc123; sid=xyz");
        let _ = fs::remove_dir_all(&tmp);
    }
}
