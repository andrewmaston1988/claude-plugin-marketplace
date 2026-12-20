use serde_json::{Value, json};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::error::Error;
use crate::fsx::{self, write_json_atomic};
use crate::http::client::HttpClient;
use crate::markers::now_ms;
use crate::usage::cache::{USAGE_TTL_MS, cached_reading, quota_ttl_ms, usage_cache_path};
use crate::usage::normalize::{
    UsageSnapshot, none_snapshot, normalize_antigravity, normalize_claude, normalize_ollama,
};

pub use crate::cli::usage_codex::fetch_codex_live;
pub use crate::cli::usage_providers::{
    cursor_cookie_path, cursor_snapshot_from_cached, fetch_antigravity_live, fetch_cursor_live,
    parse_antigravity_usage, parse_cursor_current_period, save_cursor_cookie,
};

pub fn save_secret_file(path: &Path, text: &str) -> Result<(), Error> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| Error::with_code(e.to_string(), 1))?;
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        f.write_all(text.as_bytes())
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        fs::rename(&tmp, path).map_err(|e| Error::with_code(e.to_string(), 1))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fsx::write_text_atomic(path, text).map_err(|e| Error::with_code(e.to_string(), 1))
    }
}

pub fn save_cookie_file(path: &Path, value: &str) -> Result<(), Error> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(Error::with_code("cookie value must not be empty", 1));
    }
    let payload = serde_json::to_string_pretty(&json!({ "cookie": trimmed, "savedAt": now_ms() }))
        .map_err(|e| Error::with_code(e.to_string(), 1))?;
    save_secret_file(path, &(payload + "\n"))
}

pub fn load_cookie_value(path: &Path) -> Option<String> {
    if let Some(v) = fsx::read_json(path) {
        if let Some(s) = v.get("cookie").and_then(Value::as_str) {
            let t = s.trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    let text = fs::read_to_string(path).ok()?;
    let t = text.trim();
    if t.is_empty() { None } else { Some(t.to_string()) }
}

pub fn http_request_sync(
    method: reqwest::Method,
    url: &str,
    headers: &[(String, String)],
    body: Option<Vec<u8>>,
    timeout: Duration,
) -> Option<(u16, Vec<u8>)> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    let client = HttpClient::new();
    let resp = rt.block_on(client.request(method, url, headers, body, timeout)).ok()?;
    Some((resp.status, resp.body))
}

fn read_claude_oauth_token() -> Option<String> {
    let cred_path = env::var_os("SWARM_CREDENTIALS")
        .map(PathBuf::from)
        .or_else(|| crate::paths::home().ok().map(|h| h.join(".claude").join(".credentials.json")))?;
    let raw = fsx::read_json(&cred_path)?;
    raw.get("claudeAiOauth")
        .and_then(|o| o.get("accessToken"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Parse Claude OAuth usage `limits[]` and compute unscoped account exhaustion.
pub fn parse_claude_usage(raw: &Value) -> Value {
    let mut limits = Vec::new();
    if let Some(arr) = raw.get("limits").and_then(Value::as_array) {
        for l in arr {
            let kind = l.get("kind").and_then(Value::as_str).unwrap_or("");
            let percent = l.get("percent").and_then(Value::as_f64).unwrap_or(0.0);
            let scope = l
                .get("scope")
                .and_then(|s| s.get("model"))
                .and_then(|m| m.get("display_name"))
                .and_then(Value::as_str)
                .map(str::to_string);
            limits.push(json!({
                "kind": kind,
                "percent": percent,
                "severity": l.get("severity").cloned().unwrap_or(Value::Null),
                "resetsAt": l.get("resets_at").cloned().unwrap_or(Value::Null),
                "scope": scope,
            }));
        }
    }
    let unscoped: Vec<&Value> = limits
        .iter()
        .filter(|l| l.get("scope").and_then(Value::as_str).is_none())
        .collect();
    let pool: Vec<&Value> = if unscoped.is_empty() {
        limits.iter().collect()
    } else {
        unscoped
    };
    let exhausted = pool
        .iter()
        .any(|l| l.get("percent").and_then(Value::as_f64).is_some_and(|p| p >= 100.0));
    json!({ "provider": "claude", "limits": limits, "exhausted": exhausted })
}

pub fn read_cached_or_none(provider: &str, cfg: &Value, state_dir: &Path, now: i64) -> UsageSnapshot {
    let ttl = if provider == "claude" { quota_ttl_ms(cfg) } else { USAGE_TTL_MS };
    if let Some(cached) = cached_reading(provider, state_dir, ttl, now) {
        let fetched = cached.get("fetchedAt").and_then(Value::as_i64);
        let as_of = cached.get("asOf").and_then(Value::as_str).map(str::to_string);
        return match provider {
            "claude" => normalize_claude(&cached, "stale", as_of, fetched, None, None),
            "ollama" => normalize_ollama(&cached),
            "antigravity" => normalize_antigravity(&cached, now),
            "cursor" => cursor_snapshot_from_cached(&cached, "stale"),
            _ => none_snapshot(provider, "usage"),
        };
    }
    none_snapshot(provider, "usage")
}

pub fn fetch_claude_live(cfg: &Value, state_dir: &Path, force: bool) -> UsageSnapshot {
    let now = now_ms();
    let ttl = quota_ttl_ms(cfg);
    if !force {
        if let Some(cached) = cached_reading("claude", state_dir, ttl, now) {
            if cached.get("provenance").and_then(Value::as_str) == Some("cached") {
                let fetched = cached.get("fetchedAt").and_then(Value::as_i64);
                let as_of = cached.get("asOf").and_then(Value::as_str).map(str::to_string);
                return normalize_claude(&cached, "cache", as_of, fetched, None, None);
            }
        }
    }
    let Some(token) = read_claude_oauth_token() else {
        return none_snapshot("claude", "claude-oauth-usage");
    };
    let headers = vec![
        ("authorization".to_string(), format!("Bearer {token}")),
        ("anthropic-beta".to_string(), "oauth-2025-04-20".to_string()),
        ("user-agent".to_string(), "claude-code/2.0".to_string()),
    ];
    let Some((status, body)) = http_request_sync(
        reqwest::Method::GET,
        "https://api.anthropic.com/api/oauth/usage",
        &headers,
        None,
        Duration::from_secs(10),
    ) else {
        return read_cached_or_none("claude", cfg, state_dir, now);
    };
    if status != 200 {
        return read_cached_or_none("claude", cfg, state_dir, now);
    }
    let Ok(raw) = serde_json::from_slice::<Value>(&body) else {
        return read_cached_or_none("claude", cfg, state_dir, now);
    };
    let result = parse_claude_usage(&raw);
    if result.get("limits").and_then(Value::as_array).is_none_or(Vec::is_empty) {
        return read_cached_or_none("claude", cfg, state_dir, now);
    }
    let _ = write_json_atomic(
        &usage_cache_path("claude", state_dir),
        &json!({ "fetchedAt": now, "result": result }),
    );
    normalize_claude(&result, "live", None, Some(now), None, None)
}

pub fn ollama_cookie_path(cfg: &Value, state_dir: &Path) -> PathBuf {
    cfg.get("providers")
        .and_then(|p| p.get("ollama"))
        .and_then(|o| o.get("cloud"))
        .and_then(|c| c.get("ollama"))
        .and_then(|o| o.get("cookiePath"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("ollama-cookie.json"))
}

pub fn parse_ollama_settings_html(html: &str) -> Option<Value> {
    let re = regex::Regex::new(r"(?i)(session|weekly)[^%]{0,80}?(\d{1,3}(?:\.\d+)?)\s*%").ok()?;
    let mut session_pct: Option<f64> = None;
    let mut weekly_pct: Option<f64> = None;
    for cap in re.captures_iter(html) {
        let kind = cap[1].to_ascii_lowercase();
        let Ok(pct) = cap[2].parse::<f64>() else {
            continue;
        };
        if kind == "session" && session_pct.is_none() {
            session_pct = Some(pct);
        } else if kind == "weekly" && weekly_pct.is_none() {
            weekly_pct = Some(pct);
        }
    }
    if session_pct.is_none() && weekly_pct.is_none() {
        return None;
    }
    let exhausted = session_pct.is_some_and(|p| p >= 100.0)
        || weekly_pct.is_some_and(|p| p >= 100.0);
    Some(json!({
        "provider": "ollama",
        "state": if exhausted { "exhausted" } else { "ok" },
        "sessionPctUsed": session_pct,
        "weeklyPctUsed": weekly_pct,
    }))
}

fn ollama_unknown(reason: &str, cookie_path: &Path) -> UsageSnapshot {
    let mut snap = none_snapshot("ollama", "ollama-settings");
    snap.reason = Some(reason.to_string());
    snap.cookie_path = Some(cookie_path.to_string_lossy().into_owned());
    snap
}

pub fn fetch_ollama_live(cfg: &Value, state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    if let Some(cached) = cached_reading("ollama", state_dir, USAGE_TTL_MS, now) {
        if cached.get("provenance").and_then(Value::as_str) == Some("cached") {
            return normalize_ollama(&cached);
        }
    }
    let cookie_path = ollama_cookie_path(cfg, state_dir);
    let Some(cookie) = load_cookie_value(&cookie_path) else {
        return ollama_unknown("no-cookie", &cookie_path);
    };
    let headers = vec![("cookie".to_string(), cookie)];
    let Some((status, body)) = http_request_sync(
        reqwest::Method::GET,
        "https://ollama.com/settings",
        &headers,
        None,
        Duration::from_secs(10),
    ) else {
        return read_cached_or_none("ollama", cfg, state_dir, now);
    };
    if status == 401 || status == 403 {
        return ollama_unknown("expired-cookie", &cookie_path);
    }
    if status == 200 {
        let html = String::from_utf8_lossy(&body);
        if let Some(mut parsed) = parse_ollama_settings_html(&html) {
            let _ = write_json_atomic(
                &usage_cache_path("ollama", state_dir),
                &json!({ "fetchedAt": now, "result": parsed }),
            );
            if let Some(obj) = parsed.as_object_mut() {
                obj.insert("provenance".into(), json!("live"));
                obj.insert("fetchedAt".into(), json!(now));
            }
            return normalize_ollama(&parsed);
        }
        return ollama_unknown("unparseable", &cookie_path);
    }
    read_cached_or_none("ollama", cfg, state_dir, now)
}
