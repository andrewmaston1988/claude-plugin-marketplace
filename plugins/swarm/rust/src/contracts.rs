pub const RETIRED_SHORTHANDS: &[&str] = &["haiku", "sonnet", "opus", "fable"];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct InferredIdentity {
    pub provider: Option<&'static str>,
    pub runner: Option<&'static str>,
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
