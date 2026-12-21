use serde_json::Value;
use std::fs;
use std::path::Path;

use crate::leaf_mcp::{strip_paren_args, tool_list};
use crate::paths;

pub const DEFAULT_TOOLS: &str = "Read,Grep,Glob";

/// Port of `mcpTools` (`src/manifest-task-policy.mjs:18-22`).
pub fn mcp_tools() -> Vec<String> {
    let Ok(home) = paths::home() else {
        return Vec::new();
    };
    mcp_tools_from_file(&home.join(".claude.json"))
}

pub fn mcp_tools_from_file(path: &Path) -> Vec<String> {
    let Ok(text) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    val.get("mcpServers")
        .and_then(Value::as_object)
        .map(|obj| obj.keys().map(|k| format!("mcp__{k}")).collect())
        .unwrap_or_default()
}

/// Port of `defaultToolsFor` (`src/manifest-task-policy.mjs:25-27`).
pub fn default_tools_for(provider: Option<&str>, mcp: &[String]) -> String {
    if matches!(provider, Some("codex") | Some("antigravity")) {
        return DEFAULT_TOOLS.to_string();
    }
    let mut parts = vec![DEFAULT_TOOLS.to_string(), "Skill".to_string()];
    parts.extend(mcp.iter().cloned());
    parts.join(",")
}

fn tool_names(allowed_tools: Option<&str>) -> Vec<String> {
    let Some(s) = allowed_tools else {
        return Vec::new();
    };
    tool_list(s)
        .into_iter()
        .map(|t| strip_paren_args(t).to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

/// Port of `hasWriteTools` (`src/manifest-task-policy.mjs:34-36`).
pub fn has_write_tools(allowed_tools: Option<&str>) -> bool {
    tool_names(allowed_tools)
        .iter()
        .any(|t| matches!(t.as_str(), "edit" | "write" | "bash" | "notebookedit"))
}

/// Port of `holdsEditTools` (`src/manifest-task-policy.mjs:39-41`).
pub fn holds_edit_tools(allowed_tools: Option<&str>) -> bool {
    tool_names(allowed_tools)
        .iter()
        .any(|t| matches!(t.as_str(), "edit" | "write" | "notebookedit"))
}

/// Port of `resolveWorktreeName` (`src/manifest-task-policy.mjs:62-70`).
/// `runner_can_edit` is an optional provider-specific override (e.g. `Some(true)` for always-writer runners).
pub fn resolve_worktree_name(
    t: &Value,
    runner_can_edit: Option<&dyn Fn(&Value) -> Option<bool>>,
) -> Option<String> {
    if let Some(wt) = t.get("worktreeName").and_then(Value::as_str) {
        return Some(wt.to_string());
    }
    if t.get("compute").is_some()
        || t.get("integrate").is_some()
        || t.get("manifest").is_some()
        || t.get("isDigest").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let can_edit = runner_can_edit
        .and_then(|f| f(t))
        .unwrap_or_else(|| has_write_tools(t.get("allowedTools").and_then(Value::as_str)));
    if !can_edit {
        return None;
    }
    t.get("workspace")
        .and_then(Value::as_str)
        .or_else(|| t.get("id").and_then(Value::as_str))
        .map(str::to_string)
}

/// Port of `isSharedTree` (`src/manifest-task-policy.mjs:140-142`).
pub fn is_shared_tree(t: &Value) -> bool {
    t.get("workspace")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
}

/// Port of `isAgentless` (`src/manifest-task-policy.mjs:151-153`).
pub fn is_agentless(t: &Value) -> bool {
    let model = t.get("model").and_then(Value::as_str);
    t.get("compute").is_some()
        || t.get("integrate").is_some()
        || matches!(model, Some("compute") | Some("integrate"))
}

/// Port of `isSentinelModel` (`src/manifest-task-policy.mjs:159-161`).
pub fn is_sentinel_model(model: Option<&str>) -> bool {
    matches!(model, Some("compute") | Some("integrate") | Some("manifest"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_write_tools_is_case_insensitive_and_ignores_readers() {
        assert!(has_write_tools(Some("Read,edit")));
        assert!(has_write_tools(Some("WRITE")));
        assert!(has_write_tools(Some("Bash")));
        assert!(has_write_tools(Some("NotebookEdit")));
        assert!(!has_write_tools(Some("Read,Grep,Glob")));
        assert!(!has_write_tools(None));
    }

    #[test]
    fn default_tools_for_includes_mcp_only_for_claude_and_ollama() {
        let mcp = vec!["mcp__scout__search".to_string()];
        let claude = default_tools_for(Some("claude"), &mcp);
        assert!(claude.contains("Skill") && claude.contains("mcp__scout__search"));
        let ollama = default_tools_for(Some("ollama"), &mcp);
        assert!(ollama.contains("Skill") && ollama.contains("mcp__scout__search"));
        let codex = default_tools_for(Some("codex"), &mcp);
        assert!(!codex.contains("Skill") && !codex.contains("mcp__scout__search"));
    }
}
