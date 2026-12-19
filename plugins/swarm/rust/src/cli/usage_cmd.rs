use serde_json::{Value, json};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::config::load as load_config;
use crate::error::Error;
use crate::flags::get_flag;
use crate::fsx::{self, write_json_atomic};
use crate::http::client::HttpClient;
use crate::markers::now_ms;
use crate::providers::enabled_provider_ids;
use crate::ui;
use crate::usage::cache::{USAGE_TTL_MS, cached_reading, quota_ttl_ms, usage_cache_path};
use crate::usage::normalize::{
    UsageSnapshot, none_snapshot, normalize_claude, normalize_legacy_name, normalize_ollama,
};
use crate::usage::read_cached_usage;
use crate::usage::render::{format_reset_time, notable_lines, provenance_banner};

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

fn save_cookie_file(path: &Path, value: &str) -> Result<(), Error> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(Error::with_code("cookie value must not be empty", 1));
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| Error::with_code(e.to_string(), 1))?;
        }
        let payload = serde_json::to_string_pretty(&json!({ "cookie": trimmed, "savedAt": now_ms() }))
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        f.write_all(payload.as_bytes())
            .and_then(|_| f.write_all(b"\n"))
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        fs::rename(&tmp, path).map_err(|e| Error::with_code(e.to_string(), 1))?;
        return Ok(());
    }
    #[cfg(not(unix))]
    {
        write_json_atomic(path, &json!({ "cookie": trimmed, "savedAt": now_ms() }))
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        Ok(())
    }
}

fn load_cookie_value(path: &Path) -> Option<String> {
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

fn http_get_sync(url: &str, headers: &[(String, String)], timeout: Duration) -> Option<(u16, Vec<u8>)> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    let client = HttpClient::new();
    let resp = rt.block_on(client.get(url, headers, timeout)).ok()?;
    Some((resp.status, resp.body))
}

fn format_usage_lines(usages: &[UsageSnapshot]) -> Vec<String> {
    let mut lines = Vec::new();
    for u in usages {
        if u.limits.is_empty() {
            lines.push(format!("{}: {}", u.provider, u.state));
            continue;
        }
        let parts: Vec<String> = u
            .limits
            .iter()
            .map(|l| {
                let mut s = format!("{} {:.0}%", l.kind, l.percent);
                if let Some(reset) = format_reset_time(l.resets_at.as_deref()) {
                    s.push_str(&format!(" (resets {reset})"));
                }
                s
            })
            .collect();
        lines.push(format!("{}: {}", u.provider, parts.join(" · ")));
    }
    lines
}

fn read_cached_or_none(provider: &str, cfg: &Value, state_dir: &Path, now: i64) -> UsageSnapshot {
    let ttl = if provider == "claude" { quota_ttl_ms(cfg) } else { USAGE_TTL_MS };
    if let Some(cached) = cached_reading(provider, state_dir, ttl, now) {
        let fetched = cached.get("fetchedAt").and_then(Value::as_i64);
        let as_of = cached.get("asOf").and_then(Value::as_str).map(str::to_string);
        return match provider {
            "claude" => normalize_claude(&cached, "stale", as_of, fetched, None, None),
            "ollama" => normalize_ollama(&cached),
            _ => none_snapshot(provider, "usage"),
        };
    }
    none_snapshot(provider, "usage")
}

fn parse_claude_usage(raw: &Value) -> Value {
    let mut limits = Vec::new();
    let mut exhausted = false;
    for (key, kind) in [("five_hour", "session"), ("seven_day", "weekly")] {
        if let Some(entry) = raw.get(key).and_then(Value::as_object) {
            if let Some(pct) = entry.get("utilization").and_then(Value::as_f64) {
                let rounded = pct.round();
                if rounded >= 100.0 {
                    exhausted = true;
                }
                limits.push(json!({
                    "kind": kind,
                    "percent": rounded,
                    "resetsAt": entry.get("resets_at").cloned().unwrap_or(Value::Null),
                }));
            }
        }
    }
    json!({ "provider": "claude", "limits": limits, "exhausted": exhausted })
}

fn fetch_claude_live(cfg: &Value, state_dir: &Path, force: bool) -> UsageSnapshot {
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
    let Some((status, body)) = http_get_sync(
        "https://api.anthropic.com/api/oauth/usage",
        &headers,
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
    let _ = write_json_atomic(
        &usage_cache_path("claude", state_dir),
        &json!({ "fetchedAt": now, "result": result }),
    );
    normalize_claude(&result, "live", None, Some(now), None, None)
}

fn ollama_cookie_path(cfg: &Value, state_dir: &Path) -> PathBuf {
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

fn parse_ollama_settings_html(html: &str) -> Option<Value> {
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

fn fetch_ollama_live(cfg: &Value, state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    if let Some(cached) = cached_reading("ollama", state_dir, USAGE_TTL_MS, now) {
        if cached.get("provenance").and_then(Value::as_str) == Some("cached") {
            return normalize_ollama(&cached);
        }
    }
    let cookie_path = ollama_cookie_path(cfg, state_dir);
    let Some(cookie) = load_cookie_value(&cookie_path) else {
        return normalize_ollama(&json!({
            "provenance": "none",
            "reason": "no-cookie",
            "cookiePath": cookie_path.to_string_lossy(),
        }));
    };
    let headers = vec![("cookie".to_string(), cookie)];
    let Some((status, body)) = http_get_sync(
        "https://ollama.com/settings",
        &headers,
        Duration::from_secs(10),
    ) else {
        return read_cached_or_none("ollama", cfg, state_dir, now);
    };
    if status == 401 || status == 403 {
        return normalize_ollama(&json!({
            "provenance": "none",
            "reason": "expired-cookie",
            "cookiePath": cookie_path.to_string_lossy(),
        }));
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
        return normalize_ollama(&json!({
            "provenance": "none",
            "reason": "unparseable",
            "cookiePath": cookie_path.to_string_lossy(),
        }));
    }
    read_cached_or_none("ollama", cfg, state_dir, now)
}

fn cursor_cookie_path(state_dir: &Path) -> PathBuf {
    env::var_os("SWARM_CURSOR_COOKIE")
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("cursor-cookie.json"))
}

fn fetch_cursor_live(state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    let cookie_path = cursor_cookie_path(state_dir);
    let Some(cookie) = load_cookie_value(&cookie_path) else {
        return none_snapshot("cursor", "cursor-usage-summary");
    };
    let headers = vec![("cookie".to_string(), cookie)];
    let Some((status, body)) = http_get_sync(
        "https://cursor.com/api/usage-summary",
        &headers,
        Duration::from_secs(10),
    ) else {
        return none_snapshot("cursor", "cursor-usage-summary");
    };
    if status == 200 {
        if let Ok(raw) = serde_json::from_slice::<Value>(&body) {
            let plan = raw
                .get("individualUsage")
                .and_then(|u| u.get("plan"));
            let used = plan.and_then(|p| p.get("used")).and_then(Value::as_f64);
            let limit = plan.and_then(|p| p.get("limit")).and_then(Value::as_f64);
            let resets_at = raw
                .get("billingCycleEnd")
                .and_then(Value::as_str)
                .map(str::to_string);
            if let (Some(u), Some(l)) = (used, limit)
                && l > 0.0
            {
                let pct = ((u / l) * 100.0).round().clamp(0.0, 100.0);
                let result = json!({ "provider": "cursor", "summary": raw, "pctUsed": pct, "resetsAt": resets_at });
                let _ = write_json_atomic(
                    &usage_cache_path("cursor", state_dir),
                    &json!({ "fetchedAt": now, "result": result }),
                );
                let mut snap = none_snapshot("cursor", "cursor-usage-summary");
                snap.state = if pct >= 100.0 { "exhausted" } else { "ok" }.to_string();
                snap.provenance = "live".to_string();
                snap.fetched_at = Some(now);
                snap.limits.push(crate::usage::normalize::UsageLimit {
                    kind: "weekly".to_string(),
                    percent: pct,
                    resets_at,
                    scope: Some("account-wide".to_string()),
                    window: None,
                });
                return snap;
            }
            let mut snap = none_snapshot("cursor", "cursor-usage-summary");
            snap.reason = Some("unparseable".to_string());
            return snap;
        }
    }
    none_snapshot("cursor", "cursor-usage-summary")
}

pub fn read_all_provider_usage(
    cfg: &Value,
    state_dir: &Path,
    provider: Option<&str>,
    live: bool,
) -> Vec<UsageSnapshot> {
    let now = now_ms();
    let cached = read_cached_usage(cfg, state_dir, Some(now));
    if !live {
        return match provider {
            Some(p) => cached.into_iter().filter(|u| u.provider == p).collect(),
            None => cached,
        };
    }
    let enabled = enabled_provider_ids(cfg);
    let mut out = Vec::new();
    for id in enabled {
        if let Some(p) = provider
            && p != id
        {
            continue;
        }
        match id.as_str() {
            "claude" => out.push(fetch_claude_live(cfg, state_dir, provider.is_some())),
            "ollama" => out.push(fetch_ollama_live(cfg, state_dir)),
            "cursor" => out.push(fetch_cursor_live(state_dir)),
            other => {
                if let Some(snap) = cached.iter().find(|u| u.provider == other) {
                    out.push(snap.clone());
                }
            }
        }
    }
    out
}

pub fn run_usage(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv.iter().skip(1).map(|s| s.to_string_lossy().into_owned()).collect();
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let selected = get_flag("provider", &rest).map(|s| normalize_legacy_name(&s));
    let usages = read_all_provider_usage(&cfg, state_dir, selected.as_deref(), true);
    let now = now_ms();
    for line in format_usage_lines(&usages) {
        ui::out(&line);
    }
    for line in notable_lines(&usages, now) {
        ui::out(&line);
    }
    let exhausted = usages
        .iter()
        .any(|u| u.provider == "claude" && u.state == "exhausted" && u.provenance != "stale");
    Ok(if exhausted { 1 } else { 0 })
}

pub fn run_quota(_argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    let snap = fetch_claude_live(&cfg, state_dir, false);
    let now = now_ms();
    for line in format_usage_lines(std::slice::from_ref(&snap)) {
        ui::out(&line);
    }
    for line in notable_lines(std::slice::from_ref(&snap), now) {
        ui::out(&line);
    }
    Ok(if snap.state == "exhausted" && snap.provenance != "stale" { 1 } else { 0 })
}

pub fn run_ollama_usage(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv.iter().skip(1).map(|s| s.to_string_lossy().into_owned()).collect();
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    if let Some(cookie) = get_flag("cookie", &rest) {
        save_cookie_file(&ollama_cookie_path(&cfg, state_dir), &cookie)?;
    }
    let snap = fetch_ollama_live(&cfg, state_dir);
    let now = now_ms();
    for line in provenance_banner(&snap, now) {
        ui::out(&line);
    }
    for line in format_usage_lines(std::slice::from_ref(&snap)) {
        ui::out(&line);
    }
    for line in notable_lines(std::slice::from_ref(&snap), now) {
        ui::out(&line);
    }
    Ok(if snap.provenance == "live" && snap.state == "exhausted" { 1 } else { 0 })
}

pub fn run_cursor_usage(argv: &[OsString], _plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv.iter().skip(1).map(|s| s.to_string_lossy().into_owned()).collect();
    if let Some(cookie) = get_flag("cookie", &rest) {
        if let Err(e) = save_cookie_file(&cursor_cookie_path(state_dir), &cookie) {
            ui::out(&e.message);
            return Ok(1);
        }
    }
    let snap = fetch_cursor_live(state_dir);
    let now = now_ms();
    for line in format_usage_lines(std::slice::from_ref(&snap)) {
        ui::out(&line);
    }
    for line in notable_lines(std::slice::from_ref(&snap), now) {
        ui::out(&line);
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_live_parse_normalizes_ok_and_exhausted() {
        let ok_raw = json!({
            "five_hour": { "utilization": 42.4, "resets_at": "2026-12-20T00:00:00Z" },
            "seven_day": { "utilization": 15.0, "resets_at": "2026-12-26T00:00:00Z" }
        });
        let snap = normalize_claude(&parse_claude_usage(&ok_raw), "live", None, Some(1000), None, None);
        assert_eq!(snap.state, "ok");
        assert_eq!(snap.limits.len(), 2);
        assert_eq!(snap.limits[0].percent, 42.0);

        let ex_raw = json!({ "five_hour": { "utilization": 100.0 } });
        let ex = normalize_claude(&parse_claude_usage(&ex_raw), "live", None, Some(1000), None, None);
        assert_eq!(ex.state, "exhausted");
        assert_eq!(ex.limits.len(), 1);
    }

    #[test]
    fn ollama_settings_parse_normalizes_ok_and_exhausted() {
        let parsed = parse_ollama_settings_html("<div>Session usage: 25%</div><div>Weekly usage: 60%</div>").unwrap();
        let snap = normalize_ollama(&parsed);
        assert_eq!(snap.state, "ok");
        assert_eq!(snap.limits.len(), 2);

        let ex_parsed = parse_ollama_settings_html("<div>Session usage: 100%</div>").unwrap();
        let ex = normalize_ollama(&ex_parsed);
        assert_eq!(ex.state, "exhausted");
        assert_eq!(ex.limits.len(), 1);
    }
}
