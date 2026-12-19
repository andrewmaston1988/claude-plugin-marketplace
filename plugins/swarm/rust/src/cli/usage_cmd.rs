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

fn dirs_home() -> Option<PathBuf> {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn read_claude_oauth_token() -> Option<String> {
    let cred_path = env::var_os("SWARM_CREDENTIALS")
        .map(PathBuf::from)
        .or_else(|| dirs_home().map(|h| h.join(".claude").join(".credentials.json")))?;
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
    write_json_atomic(path, &json!({ "cookie": trimmed, "savedAt": now_ms() }))
        .map_err(|e| Error::with_code(e.to_string(), 1))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    Ok(())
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
    let mut limits = Vec::new();
    for (key, kind) in [("five_hour", "session"), ("seven_day", "weekly")] {
        if let Some(entry) = raw.get(key).and_then(Value::as_object) {
            if let Some(pct) = entry.get("utilization").and_then(Value::as_f64) {
                limits.push(json!({
                    "kind": kind,
                    "pctUsed": pct.round(),
                    "resetsAt": entry.get("resets_at").cloned().unwrap_or(Value::Null),
                }));
            }
        }
    }
    let result = json!({ "provider": "claude", "limits": limits });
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

fn fetch_ollama_live(cfg: &Value, state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    let cookie_path = ollama_cookie_path(cfg, state_dir);
    let Some(cookie) = load_cookie_value(&cookie_path) else {
        return normalize_ollama(&json!({
            "provenance": "none",
            "reason": "no-cookie",
            "cookiePath": cookie_path.to_string_lossy(),
        }));
    };
    let headers = vec![("cookie".to_string(), cookie)];
    let Some((status, _)) = http_get_sync(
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
            let result = json!({ "provider": "cursor", "summary": raw });
            let _ = write_json_atomic(
                &usage_cache_path("cursor", state_dir),
                &json!({ "fetchedAt": now, "result": result }),
            );
            let mut snap = none_snapshot("cursor", "cursor-usage-summary");
            snap.state = "ok".to_string();
            snap.provenance = "live".to_string();
            snap.fetched_at = Some(now);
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
