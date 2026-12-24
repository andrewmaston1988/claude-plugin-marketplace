//! Recognising a rate limit or a quota hit in what a leaf printed.

use serde_json::Value;
use std::sync::OnceLock;

use regex::Regex;

use crate::usage::normalize::UsageSnapshot;

/// Plain-text, case-insensitive match against the configured patterns.
pub fn matches_any_pattern(text: &str, patterns: &[String]) -> bool {
    let lower = text.to_ascii_lowercase();
    patterns
        .iter()
        .any(|p| !p.is_empty() && lower.contains(&p.to_ascii_lowercase()))
}

/// The operator's own list when the config has one, the shipped defaults otherwise.
pub fn config_patterns(cfg: &Value, key: &str, defaults: &[&str]) -> Vec<String> {
    cfg.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_else(|| defaults.iter().map(|s| (*s).to_string()).collect())
}

/// A quota word a provider uses for its own limit. Only its own leaves read it: the text
/// classified is a whole transcript, so a leaf quoting another provider would otherwise match.
fn provider_quota_patterns(provider: Option<&str>) -> &'static [&'static str] {
    match provider.map(str::to_ascii_lowercase).as_deref() {
        Some("ollama") => &["usage limit, add extra usage"],
        Some("codex") => &["hit your usage limit"],
        Some("cursor") => &["free_user_usage_limit", "pro_user_usage_limit", "usage limit"],
        _ => &[],
    }
}

/// A provider's own name for a transient rate limit.
fn provider_rate_patterns(provider: Option<&str>) -> &'static [&'static str] {
    match provider.map(str::to_ascii_lowercase).as_deref() {
        Some("cursor") => &["resource_exhausted"],
        _ => &[],
    }
}

fn has_any_plain(lower: &str, patterns: &[&str]) -> bool {
    patterns.iter().any(|p| !p.is_empty() && lower.contains(p))
}

/// The built-in rate-limit wording. A bare `429` is a whole number, never a count such as
/// `14290` or a `file:429` source location; only a status or code key may separate it.
fn rate_limit_wording(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r#"(?i)rate.?limit|(?:^|[^:\w])429(?:\W|$)|(?:status|code)"?\s*[:=]\s*429(?:\W|$)|too many requests"#,
        )
        .unwrap()
    });
    re.is_match(text)
}

/// When the limit resets, as the provider's own message gives it: an instant for the
/// `|<epoch seconds>` form, otherwise its words ("3pm (Europe/London)").
pub fn parse_quota_reset(text: &str) -> Option<String> {
    static EPOCH: OnceLock<Regex> = OnceLock::new();
    static WORDS: OnceLock<Regex> = OnceLock::new();
    let epoch = EPOCH.get_or_init(|| Regex::new(r"\|(\d{10})\b").unwrap());
    if let Some(secs) = epoch.captures(text).and_then(|c| c[1].parse::<i64>().ok()) {
        return Some(crate::clock::ms_to_iso(secs * 1_000));
    }
    let words = WORDS.get_or_init(|| {
        Regex::new(r#"(?i)(?:will reset|resets?|try again) at ([^\n."]+)"#).unwrap()
    });
    words
        .captures(text)
        .map(|c| c[1].trim().to_string())
        .filter(|s| !s.is_empty())
}

/// The reset a stored usage reading supplies: only from limits that are used up, and the
/// latest of them, because the provider stays shut until every one has reset.
pub fn stored_reset(snap: &UsageSnapshot) -> Option<String> {
    snap.limits
        .iter()
        .filter(|l| l.percent >= 100.0)
        .filter_map(|l| l.resets_at.clone())
        .max_by_key(|iso| crate::markers::parse_iso_ms(iso))
}

/// A quota hit: the operator's patterns, plus the provider's own wording.
pub fn matches_quota(text: &str, patterns: &[String], provider: Option<&str>) -> bool {
    matches_any_pattern(text, patterns)
        || has_any_plain(&text.to_ascii_lowercase(), provider_quota_patterns(provider))
}

/// A rate limit: the built-in wording, plus the operator's patterns and the provider's own.
pub fn matches_rate_limit(text: &str, patterns: &[String], provider: Option<&str>) -> bool {
    rate_limit_wording(text)
        || matches_any_pattern(text, patterns)
        || has_any_plain(&text.to_ascii_lowercase(), provider_rate_patterns(provider))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shipped_rate_patterns() -> Vec<String> {
        crate::config::DEFAULT_RATE_LIMIT_PATTERNS
            .iter()
            .map(|s| (*s).to_string())
            .collect()
    }

    #[test]
    fn a_bare_429_counts_only_as_a_whole_number_never_a_source_line() {
        let pats = shipped_rate_patterns();
        for text in [
            "the run spent 14290 tokens",
            "see src/main.rs:429:7 for details",
            "1429",
            "the answer is 4290",
        ] {
            assert!(!matches_rate_limit(text, &pats, None), "false rate limit: {text}");
        }
        for text in [
            "HTTP 429",
            "{\"status\":429}",
            "rate limit exceeded",
            "Too Many Requests",
            "rate-limit",
        ] {
            assert!(matches_rate_limit(text, &pats, None), "missed rate limit: {text}");
        }
    }

    #[test]
    fn a_providers_limit_wording_counts_only_on_its_own_leaves() {
        let none: Vec<String> = Vec::new();
        assert!(matches_quota(
            "You've hit your usage limit. Upgrade to Pro.",
            &none,
            Some("codex")
        ));
        assert!(!matches_quota(
            "You've hit your usage limit. Upgrade to Pro.",
            &none,
            Some("ollama")
        ));
        assert!(matches_quota(
            "your usage limit, add extra usage: ollama.com/settings",
            &none,
            Some("ollama")
        ));
        assert!(!matches_quota(
            "your usage limit, add extra usage: ollama.com/settings",
            &none,
            Some("claude")
        ));
        assert!(!matches_rate_limit("RESOURCE_EXHAUSTED", &none, Some("claude")));
        assert!(matches_rate_limit("RESOURCE_EXHAUSTED", &none, Some("cursor")));
    }

    #[test]
    fn a_limit_message_gives_its_reset_time() {
        for (text, want) in [
            ("Claude AI usage limit reached|1751210400", Some("2025-06-29T15:20:00.000Z")),
            (r#"{"m":"limit hit, will reset at 3pm (Europe/London)."}"#, Some("3pm (Europe/London)")),
            ("You've hit your usage limit. Try again at 9:58 PM.", Some("9:58 PM")),
            ("usage limit reached", None),
        ] {
            assert_eq!(parse_quota_reset(text).as_deref(), want, "{text}");
        }
    }

    #[test]
    fn a_stored_reading_gives_the_latest_reset_of_the_limits_used_up() {
        let limit = |percent: f64, at: &str| crate::usage::normalize::UsageLimit {
            kind: "k".into(),
            percent,
            resets_at: Some(at.into()),
            scope: None,
            window: None,
        };
        let mut snap = crate::usage::normalize::none_snapshot("claude", "test");
        snap.limits = vec![limit(100.0, "2026-12-24T12:00:00Z"), limit(60.0, "2026-12-28T00:00:00Z")];
        assert_eq!(stored_reset(&snap).as_deref(), Some("2026-12-24T12:00:00Z"));
        snap.limits.push(limit(100.0, "2026-12-26T00:00:00Z"));
        assert_eq!(stored_reset(&snap).as_deref(), Some("2026-12-26T00:00:00Z"));
        snap.limits.retain(|l| l.percent < 100.0);
        assert_eq!(stored_reset(&snap), None);
    }
}
