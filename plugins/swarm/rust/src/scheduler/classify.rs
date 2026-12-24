//! Recognising a rate limit or a quota hit in what a leaf printed.

use serde_json::Value;
use std::sync::OnceLock;

use regex::Regex;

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
}
