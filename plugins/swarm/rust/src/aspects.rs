pub const UNIVERSAL: &[&str] = &["adherence", "handoff", "truthfulness", "depth"];
pub const CAPABILITY: &[&str] = &[
    "discrimination",
    "code",
    "impl",
    "search",
    "web",
    "vision",
    "geometry",
];
pub const ASPECTS: &[&str] = &[
    "adherence",
    "handoff",
    "truthfulness",
    "depth",
    "discrimination",
    "code",
    "impl",
    "search",
    "web",
    "vision",
    "geometry",
];
pub const OUTCOMES: &[&str] = &[
    "completed",
    "wrong",
    "failed",
    "timeout",
    "session-died",
    "not-capable",
    "quota",
    "rate-limited",
    "harness",
];
pub const INFRA_OUTCOMES: &[&str] = &["quota", "rate-limited", "harness"];
pub const GRADED_OUTCOMES: &[&str] = &["completed", "wrong"];

pub fn blank_outcomes() -> serde_json::Map<String, serde_json::Value> {
    OUTCOMES
        .iter()
        .map(|&o| (o.to_string(), serde_json::json!(0)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{declared_efforts, is_valid_effort};
    use serde_json::json;

    #[test]
    fn aspects_outcomes_and_models_effort_pins() {
        assert_eq!(UNIVERSAL.len(), 4);
        assert_eq!(CAPABILITY.len(), 7);
        assert_eq!(ASPECTS.len(), 11);
        assert_eq!(OUTCOMES.len(), 9);
        assert_eq!(INFRA_OUTCOMES.len(), 3);
        assert_eq!(GRADED_OUTCOMES.len(), 2);
        for inf in INFRA_OUTCOMES {
            assert!(!GRADED_OUTCOMES.contains(inf), "INFRA and GRADED must be disjoint");
        }

        let cache = vec![json!({
            "provider": "claude",
            "model": "claude-sonnet-4-5",
            "efforts": ["low", "medium", "high"]
        })];
        let decl = declared_efforts("claude-sonnet-4-5", "claude", &cache);
        assert!(is_valid_effort(Some("high"), decl.as_ref()));
        assert!(!is_valid_effort(Some("max"), decl.as_ref()));
        let unk = declared_efforts("unknown-model", "claude", &cache);
        assert!(is_valid_effort(Some("max"), unk.as_ref()));
    }
}
