//! Recognising a rate limit or a quota hit in what a leaf printed.

use serde_json::Value;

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
