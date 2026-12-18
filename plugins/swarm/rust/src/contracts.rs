use serde_json::{Value, json};

pub const RETIRED_SHORTHANDS: &[&str] = &["haiku", "sonnet", "opus", "fable"];
pub const CONTRACT_CHECK_REASKS: usize = 3;
pub const CLAUDE_1M_CONTEXT: u64 = 1_000_000;
pub const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct InferredIdentity {
    pub provider: Option<&'static str>,
    pub runner: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredIdentity {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub explicit: bool,
}

pub fn is_ollama_cloud(model: &str) -> bool {
    let lower = model.to_ascii_lowercase();
    lower.ends_with(":cloud") || lower.ends_with("-cloud")
}

/// Port of `inferStoredIdentity` (`src/contracts.mjs:213-221`).
pub fn infer_stored_identity(model: Option<&str>) -> InferredIdentity {
    let Some(raw) = model else {
        return InferredIdentity::default();
    };
    let value = raw.trim();
    if value.is_empty() {
        return InferredIdentity::default();
    }
    let lower = value.to_ascii_lowercase();
    if RETIRED_SHORTHANDS.contains(&lower.as_str())
        || lower == "claude"
        || lower.starts_with("claude-")
    {
        return InferredIdentity {
            provider: Some("claude"),
            runner: Some("claude"),
        };
    }
    if is_ollama_cloud(value) {
        return InferredIdentity {
            provider: Some("ollama"),
            runner: Some("claude"),
        };
    }
    InferredIdentity::default()
}

/// Port of `identityOf` (`src/contracts.mjs:233-239`).
pub fn identity_of(value: &Value) -> StoredIdentity {
    let raw = match value {
        Value::String(s) => Some(s.as_str()),
        Value::Object(map) => map.get("model").and_then(Value::as_str),
        _ => None,
    };
    let model = raw.map(|s| s.trim().to_string());
    let declared = value
        .as_object()
        .and_then(|map| map.get("provider"))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let explicit = !declared.is_empty();
    let provider = if explicit {
        Some(declared)
    } else {
        infer_stored_identity(model.as_deref())
            .provider
            .map(str::to_string)
    };
    StoredIdentity {
        provider,
        model,
        explicit,
    }
}

/// Port of `identityKey` (`src/contracts.mjs:241-244`).
pub fn identity_key(value: &Value) -> String {
    let id = identity_of(value);
    json!([id.provider, id.model]).to_string()
}

/// Canonical display string (`provider/model` when explicit, else `model`).
pub fn display_identity(value: &Value) -> String {
    let id = identity_of(value);
    let model = id.model.unwrap_or_default();
    if id.explicit {
        if let Some(p) = id.provider.filter(|s| !s.is_empty()) {
            return format!("{p}/{model}");
        }
    }
    model
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infer_stored_identity_covers_claude_ollama_and_unknown() {
        assert_eq!(
            infer_stored_identity(Some("haiku")),
            InferredIdentity { provider: Some("claude"), runner: Some("claude") }
        );
        assert_eq!(
            infer_stored_identity(Some("claude-sonnet-5")),
            InferredIdentity { provider: Some("claude"), runner: Some("claude") }
        );
        assert_eq!(
            infer_stored_identity(Some("minimax-m3:cloud")),
            InferredIdentity { provider: Some("ollama"), runner: Some("claude") }
        );
        assert_eq!(
            infer_stored_identity(Some("gpt-6-luna")),
            InferredIdentity::default()
        );
    }
}
