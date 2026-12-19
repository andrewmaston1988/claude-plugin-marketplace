use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InlineKind {
    Compute,
    Integrate,
    ForEach,
    Manifest,
    Aggregate,
}

/// Classify an agentless task into its inline step kind (`src/inline-steps.mjs`).
pub fn inline_kind(task: &Value) -> Option<InlineKind> {
    if task.get("compute").is_some_and(|v| !v.is_null()) {
        Some(InlineKind::Compute)
    } else if task.get("integrate").is_some_and(|v| !v.is_null()) {
        Some(InlineKind::Integrate)
    } else if task.get("forEach").is_some_and(|v| !v.is_null()) {
        Some(InlineKind::ForEach)
    } else if task
        .get("childPlan")
        .or_else(|| task.get("manifest"))
        .is_some_and(|v| !v.is_null())
    {
        Some(InlineKind::Manifest)
    } else if task.get("aggregate").is_some_and(|v| !v.is_null()) {
        Some(InlineKind::Aggregate)
    } else {
        None
    }
}

pub fn is_agentless(task: &Value) -> bool {
    inline_kind(task).is_some()
}
