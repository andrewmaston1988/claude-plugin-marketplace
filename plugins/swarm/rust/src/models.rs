use serde_json::Value;
use std::collections::HashMap;

use crate::contracts::identity_key;
use crate::run_cost::is_cloud;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DeclaredEfforts {
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
}

/// Port of `isCloudModel` (`src/models.mjs:8-10`), delegating to `run_cost::is_cloud`.
pub fn is_cloud_model(model: &str) -> bool {
    is_cloud(None, Some(model))
}

/// Port of `isValidEffort` (`src/models.mjs:14-18`).
pub fn is_valid_effort(effort: Option<&str>, declared: Option<&DeclaredEfforts>) -> bool {
    let Some(eff) = effort else {
        return true;
    };
    let Some(dec) = declared else {
        return true;
    };
    dec.efforts.is_empty() || dec.efforts.iter().any(|e| e == eff)
}

/// Port of `effortFor` (`src/models.mjs:20-22`).
pub fn effort_for(task: &Value, declared: Option<&DeclaredEfforts>) -> String {
    if let Some(e) = task.get("effort").and_then(Value::as_str) {
        return e.to_string();
    }
    if let Some(d) = declared.and_then(|d| d.default_effort.as_deref()) {
        return d.to_string();
    }
    "medium".to_string()
}

/// Port of `declaredEfforts` (`src/models.mjs:24-38`).
pub fn declared_efforts(model: &str, provider: &str, cache: &[Value]) -> Option<DeclaredEfforts> {
    let mut entries: HashMap<String, &Value> = HashMap::new();
    for row in cache {
        if row.get("model").and_then(Value::as_str).is_some() {
            entries.insert(identity_key(row), row);
        }
    }
    let qualified = identity_key(&serde_json::json!({ "model": model, "provider": provider }));
    let bare = identity_key(&serde_json::json!({ "model": model }));
    let row = entries.get(&qualified).or_else(|| entries.get(&bare))?;

    let efforts: Vec<String> = row
        .get("efforts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let default_effort = row
        .get("defaultEffort")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    if efforts.is_empty() && default_effort.is_none() {
        return None;
    }
    Some(DeclaredEfforts {
        efforts,
        default_effort,
    })
}

/// Port of `validateEffort` (`src/manifest-model-gates.mjs:83-87`).
pub fn validate_effort(
    model: &str,
    provider: &str,
    effort: Option<&str>,
    declared: Option<&DeclaredEfforts>,
    label: &str,
    errors: &mut Vec<String>,
) {
    if !is_valid_effort(effort, declared) {
        let list = declared
            .map(|d| d.efforts.join(", "))
            .unwrap_or_default();
        errors.push(format!(
            "{label}: effort '{}' is not supported by {model} ({provider} declares: {list})",
            effort.unwrap_or("")
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn declared_efforts_is_provider_qualified_and_never_leaks_across_providers() {
        let cache = vec![json!({
            "provider": "claude",
            "model": "shared-model",
            "efforts": ["low", "high"],
            "defaultEffort": "low"
        })];
        assert!(declared_efforts("shared-model", "claude", &cache).is_some());
        assert!(declared_efforts("shared-model", "codex", &cache).is_none());
    }

    #[test]
    fn is_cloud_model_detects_cloud_suffix() {
        assert!(is_cloud_model("minimax-m2.5:cloud"));
        assert!(!is_cloud_model("claude-sonnet-4-6"));
    }
}
