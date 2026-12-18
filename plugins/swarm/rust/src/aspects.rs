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
