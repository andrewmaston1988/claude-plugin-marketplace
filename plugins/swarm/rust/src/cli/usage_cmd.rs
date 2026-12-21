use serde_json::{Value, json};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::cli::usage_live::{
    cursor_cookie_path, fetch_antigravity_live, fetch_claude_live, fetch_codex_live,
    fetch_cursor_live, fetch_ollama_live, ollama_cookie_path, save_cookie_file, save_cursor_cookie,
};
use crate::config::load as load_config;
use crate::error::Error;
use crate::flags::get_flag;
use crate::markers::now_ms;
use crate::providers::enabled_provider_ids;
use crate::ui;
use crate::usage::normalize::{UsageSnapshot, normalize_legacy_name};
use crate::usage::read_cached_usage;
use crate::usage::render::{format_reset_time, notable_lines, provenance_banner};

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
            "codex" => out.push(fetch_codex_live(cfg, state_dir)),
            "ollama" => out.push(fetch_ollama_live(cfg, state_dir)),
            "cursor" => out.push(fetch_cursor_live(cfg, state_dir)),
            "antigravity" => out.push(fetch_antigravity_live(cfg, state_dir)),
            other => {
                if let Some(snap) = cached.iter().find(|u| u.provider == other) {
                    out.push(snap.clone());
                } else {
                    out.push(crate::usage::normalize::none_snapshot(other, "usage"));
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
    let mut all = vec![snap.clone()];
    for cached in read_cached_usage(&cfg, state_dir, Some(now)) {
        if cached.provider != "claude" && !cached.limits.is_empty() {
            all.push(cached);
        }
    }
    for line in format_usage_lines(&all) {
        ui::out(&line);
    }
    for line in notable_lines(&all, now) {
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

pub fn run_cursor_usage(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv.iter().skip(1).map(|s| s.to_string_lossy().into_owned()).collect();
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    if let Some(cookie) = get_flag("cookie", &rest) {
        save_cursor_cookie(&cursor_cookie_path(state_dir), &cookie)?;
    }
    let snap = fetch_cursor_live(&cfg, state_dir);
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
    use crate::cli::usage_live::{
        parse_antigravity_usage, parse_claude_usage, parse_cursor_current_period,
        parse_ollama_settings_html,
    };
    use crate::usage::normalize::{normalize_antigravity, normalize_claude, normalize_ollama};

    #[test]
    fn claude_live_parse_handles_limits_array_and_scopes() {
        let ok_raw = json!({
            "limits": [
                { "kind": "session", "percent": 42, "resets_at": "2026-12-20T00:00:00Z" },
                { "kind": "weekly", "percent": 100, "resets_at": "2026-12-26T00:00:00Z", "scope": { "model": { "display_name": "Opus" } } }
            ]
        });
        let snap = normalize_claude(&parse_claude_usage(&ok_raw), "live", None, Some(1000), None, None);
        assert_eq!(snap.state, "ok");
        assert_eq!(snap.limits.len(), 2);

        let ex_raw = json!({ "limits": [{ "kind": "session", "percent": 100 }] });
        let ex = normalize_claude(&parse_claude_usage(&ex_raw), "live", None, Some(1000), None, None);
        assert_eq!(ex.state, "exhausted");
    }

    #[test]
    fn ollama_cursor_and_antigravity_parsers_roundtrip() {
        let parsed = parse_ollama_settings_html("<div>Session: 25%</div><div>Weekly: 60%</div>").unwrap();
        assert_eq!(normalize_ollama(&parsed).state, "ok");

        let cur = json!({ "planUsage": { "totalPercentUsed": 67.4 }, "billingCycleStart": 1700000000000i64, "billingCycleEnd": 1700604800000i64 });
        let (pct, iso) = parse_cursor_current_period(&cur).unwrap();
        assert!((pct - 67.4).abs() < 1e-9);
        assert!(iso.contains('T'));

        let agy = json!({
            "command": { "data": { "groups": [{ "buckets": [
                { "id": "gemini-5h", "remaining_fraction": 0.4, "reset_time": "2026-12-20T05:00:00Z" },
                { "id": "gemini-weekly", "remaining_fraction": 0.0, "reset_time": "2026-12-25T00:00:00Z" }
            ]}]}}
        });
        let agy_doc = parse_antigravity_usage(&agy, 1000).unwrap();
        let agy_snap = normalize_antigravity(&agy_doc, 1000);
        assert_eq!(agy_snap.state, "exhausted");
        assert_eq!(agy_snap.limits.len(), 2);
    }
}
