use chrono::{DateTime, Datelike, Local, Timelike, Weekday};

use crate::markers::ms_to_iso;
use crate::usage::normalize::{UsageLimit, UsageSnapshot};

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

fn weekday_short(w: Weekday) -> &'static str {
    match w {
        Weekday::Mon => "Mon",
        Weekday::Tue => "Tue",
        Weekday::Wed => "Wed",
        Weekday::Thu => "Thu",
        Weekday::Fri => "Fri",
        Weekday::Sat => "Sat",
        Weekday::Sun => "Sun",
    }
}

pub fn format_reset_time(iso: Option<&str>) -> Option<String> {
    let raw = iso?;
    if raw.is_empty() {
        return None;
    }
    let dt = DateTime::parse_from_rfc3339(raw).ok()?;
    let local = dt.with_timezone(&Local);
    let wd = weekday_short(local.weekday());
    let day = local.day();
    let month = MONTHS[(local.month() as usize).saturating_sub(1)];
    Some(format!(
        "{wd} {day} {month}, {:02}:{:02}",
        local.hour(),
        local.minute()
    ))
}

fn restates_provider(provider: &str, value: &str) -> bool {
    value.eq_ignore_ascii_case(provider)
}

fn strip_provider_prefix<'a>(provider: &str, kind: &'a str) -> &'a str {
    if restates_provider(provider, kind) {
        return "";
    }
    let prefix = format!("{provider} ");
    if kind.len() >= prefix.len() && kind[..prefix.len()].eq_ignore_ascii_case(&prefix) {
        &kind[prefix.len()..]
    } else {
        kind
    }
}

fn age_text(ms: i64) -> String {
    let s = ((ms as f64) / 1000.0).round().max(0.0) as i64;
    if s < 60 {
        return format!("{s}s");
    }
    if s < 3600 {
        return format!("{}m", ((s as f64) / 60.0).round() as i64);
    }
    if s < 86400 {
        return format!("{}h", ((s as f64) / 3600.0).round() as i64);
    }
    format!("{}d", ((s as f64) / 86400.0).round() as i64)
}

fn stale_age(usage: &UsageSnapshot, now: i64) -> String {
    if usage.provenance != "stale" {
        return String::new();
    }
    match usage.last_seen.or(usage.fetched_at) {
        Some(at) => age_text(now - at),
        None => String::new(),
    }
}

fn stale_age_mark(usage: &UsageSnapshot, now: i64) -> String {
    let age = stale_age(usage, now);
    if age.is_empty() {
        String::new()
    } else {
        format!("stale · read {age} ago")
    }
}

fn hold_note(usage: &UsageSnapshot, now: i64) -> String {
    if usage.provenance != "stale" {
        return String::new();
    }
    let Some(ra) = usage.retry_after.filter(|&r| r > now) else {
        return String::new();
    };
    let until = format_reset_time(Some(&ms_to_iso(ra))).unwrap_or_default();
    let reason = usage.reason.as_deref().unwrap_or("a refusal");
    format!(
        "usage endpoint answered {reason}, re-checked after {until} — the last good reading, nothing to fix"
    )
}

fn reason_title(reason: Option<&str>) -> &'static str {
    match reason {
        Some("no-cookie") => "No Cookie",
        Some("expired-cookie") => "Cookie Expired",
        Some("network-error") => "Network Error",
        Some("timeout") => "Fetch Timed Out",
        Some("unparseable") => "Page Unreadable",
        Some("stale-rate-card") => "Stale Rate Card",
        _ => "Usage Unread",
    }
}

pub fn provenance_banner(usage: &UsageSnapshot, now: i64) -> Vec<String> {
    if usage.provenance.is_empty() || usage.provenance == "live" {
        return Vec::new();
    }
    if usage.reason.is_none() && usage.provenance != "stale" {
        return Vec::new();
    }
    let title = reason_title(usage.reason.as_deref());
    let provider = if usage.provider.is_empty() {
        "ollama"
    } else {
        usage.provider.as_str()
    };
    let refresh = usage.refresh.clone().unwrap_or_else(|| {
        if provider == "ollama" {
            let suffix = usage
                .cookie_path
                .as_deref()
                .map(|cp| format!("   (writes {cp})"))
                .unwrap_or_default();
            format!("    Refresh: swarm ollama-usage --cookie '<value>'{suffix}")
        } else {
            format!("    Refresh: swarm usage --provider {provider}")
        }
    });

    if usage.reason.as_deref() == Some("stale-rate-card") {
        let last_read = usage
            .last_seen
            .map(|ls| format!(" — last read {}", ms_to_iso(ls)))
            .unwrap_or_default();
        return vec![
            format!("/!\\ {title} — {provider}'s published prices are past their re-read date{last_read}."),
            refresh,
        ];
    }
    if usage.provenance == "cached" {
        let last_seen = usage
            .last_seen
            .map(|ls| format!("  last seen: {}", ms_to_iso(ls)))
            .unwrap_or_default();
        return vec![
            format!("/!\\ {title} — figures below are cached.{last_seen}"),
            refresh,
        ];
    }
    if usage.provenance == "stale" {
        let mark = stale_age_mark(usage, now);
        let claim = if usage.reason.is_some() {
            if mark.is_empty() {
                "the refresh did not answer.".to_string()
            } else {
                format!("the refresh did not answer.  {mark}")
            }
        } else if mark.is_empty() {
            "not refreshed.".to_string()
        } else {
            format!("not refreshed for {}.", stale_age(usage, now))
        };
        let hold = hold_note(usage, now);
        let second = if hold.is_empty() {
            refresh
        } else {
            format!("    {hold}")
        };
        return vec![
            format!("/!\\ {title} — figures below are the last reading; {claim}"),
            second,
        ];
    }
    if usage.provenance == "partial" {
        let reason = usage.reason.as_deref().unwrap_or("");
        return vec![
            format!("/!\\ Partial Reading — {reason}. Figures shown are live; the rest of the reading did not answer."),
            refresh,
        ];
    }
    vec![
        format!("/!\\ {title} — no cached reading available."),
        refresh,
    ]
}

fn is_weekly_kind(kind: &str) -> bool {
    kind.to_ascii_lowercase().contains("week")
}

fn widest<'a>(pool: &[&'a UsageLimit]) -> Option<&'a UsageLimit> {
    pool.iter()
        .copied()
        .find(|l| is_weekly_kind(&l.kind))
        .or_else(|| pool.iter().copied().find(|l| l.kind == "session"))
        .or_else(|| pool.first().copied())
}

pub fn notable_lines(usages: &[UsageSnapshot], now: i64) -> Vec<String> {
    let mut lines = Vec::new();
    for u in usages {
        lines.extend(provenance_banner(u, now));
        if u.provenance == "stale" {
            continue;
        }
        if u.state == "exhausted" {
            let spent: Vec<&UsageLimit> = u.limits.iter().filter(|l| l.percent >= 100.0).collect();
            let spent_unscoped: Vec<&UsageLimit> =
                spent.iter().copied().filter(|l| l.scope.is_none()).collect();
            let all_unscoped: Vec<&UsageLimit> =
                u.limits.iter().filter(|l| l.scope.is_none()).collect();
            let all_refs: Vec<&UsageLimit> = u.limits.iter().collect();

            let chosen = widest(&spent_unscoped)
                .or_else(|| widest(&spent))
                .or_else(|| widest(&all_unscoped))
                .or_else(|| widest(&all_refs));

            let kind = chosen
                .map(|c| strip_provider_prefix(&u.provider, &c.kind))
                .unwrap_or("");
            let scope = chosen
                .and_then(|c| c.scope.as_deref())
                .filter(|s| !restates_provider(&u.provider, s) && *s != kind);
            let mut detail: Vec<&str> = Vec::new();
            if let Some(w) = chosen.and_then(|c| c.window.as_deref()) {
                detail.push(w);
            }
            if let Some(s) = scope {
                detail.push(s);
            }
            let qualifier = if detail.is_empty() {
                String::new()
            } else {
                format!(" ({})", detail.join(", "))
            };
            let what = match chosen {
                None => format!("weekly allowance exhausted{qualifier}"),
                Some(c) if is_weekly_kind(&c.kind) => {
                    format!("weekly allowance exhausted{qualifier}")
                }
                Some(c) if c.kind == "session" => format!("session limit exhausted{qualifier}"),
                Some(c) if kind.is_empty() && c.window.is_some() => {
                    let sfx = scope.map(|s| format!(" ({s})")).unwrap_or_default();
                    format!("{} limit exhausted{sfx}", c.window.as_deref().unwrap())
                }
                Some(c) => {
                    let mut parts: Vec<String> = Vec::new();
                    let label = if kind.is_empty() { &c.kind } else { kind };
                    if !label.is_empty() {
                        parts.push(label.to_string());
                    }
                    if let Some(w) = c.window.as_deref() {
                        parts.push(format!("({w})"));
                    }
                    let sfx = scope.map(|s| format!(" ({s})")).unwrap_or_default();
                    format!("{} limit exhausted{sfx}", parts.join(" "))
                }
            };
            let resets = format_reset_time(chosen.and_then(|c| c.resets_at.as_deref()))
                .map(|f| format!(", resets {f}"))
                .unwrap_or_default();
            lines.push(format!("{}: {what}{resets}", u.provider));
            continue;
        }
        if let Some(session) = u.limits.iter().find(|l| l.kind == "session") {
            if session.percent >= 100.0 {
                let resets = format_reset_time(session.resets_at.as_deref())
                    .map(|f| format!(", resets {f}"))
                    .unwrap_or_default();
                lines.push(format!("{}: session limit reached{resets}", u.provider));
            }
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::usage::normalize::{UsageLimit, none_snapshot};

    #[test]
    fn usage_notable_lines_prefers_account_wide_session_over_scoped_weekly() {
        let mut snap = none_snapshot("claude", "claude-oauth-usage");
        snap.state = "exhausted".into();
        snap.provenance = "live".into();
        snap.fetched_at = Some(1_797_800_000_000);
        snap.limits = vec![
            UsageLimit {
                kind: "weekly".into(),
                percent: 100.0,
                resets_at: Some("2026-12-27T00:00:00Z".into()),
                scope: Some("Opus".into()),
                window: None,
            },
            UsageLimit {
                kind: "session".into(),
                percent: 100.0,
                resets_at: Some("2026-12-21T06:00:00Z".into()),
                scope: None,
                window: None,
            },
        ];
        let lines = notable_lines(&[snap], 1_797_800_000_000);
        assert!(!lines.is_empty());
        assert!(lines[0].to_ascii_lowercase().contains("session"), "got: {lines:?}");
    }

    #[test]
    fn format_reset_time_formats_valid_iso_and_rejects_invalid() {
        assert!(format_reset_time(Some("2026-12-27T00:00:00Z")).is_some());
        assert!(format_reset_time(Some("not-a-date")).is_none());
        assert!(format_reset_time(None).is_none());
    }

    #[test]
    fn provenance_banner_silent_on_live_and_warns_on_stale_with_reason() {
        let mut live = none_snapshot("ollama", "ollama");
        live.provenance = "live".into();
        assert!(provenance_banner(&live, 1_797_800_000_000).is_empty());

        let mut stale = none_snapshot("ollama", "ollama");
        stale.provenance = "stale".into();
        stale.fetched_at = Some(1_797_790_000_000);
        stale.reason = Some("expired-cookie".into());
        let b = provenance_banner(&stale, 1_797_800_000_000);
        assert!(!b.is_empty(), "stale snapshot with reason must emit banner");
    }
}
