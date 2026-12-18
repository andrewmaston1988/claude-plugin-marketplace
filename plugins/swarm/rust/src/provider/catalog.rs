use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::paths;

#[derive(Debug, Clone)]
pub struct SelectedCatalog {
    pub file: String,
    pub fetched_at: i64,
    pub models: Vec<Value>,
}

fn catalog_home(env: &HashMap<String, String>) -> Option<PathBuf> {
    if let Some(h) = env.get("HOME").filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(h));
    }
    if let Some(h) = env.get("USERPROFILE").filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(h));
    }
    paths::home().ok()
}

fn read_catalog_file(path: &Path) -> Option<(i64, Vec<Value>)> {
    let text = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&text).ok()?;
    let fetched_at = val
        .get("fetchedAt")
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))?;
    let models = val
        .get("catalog")
        .and_then(|c| c.get("config"))
        .and_then(|c| c.get("models"))
        .and_then(Value::as_array)?
        .clone();
    Some((fetched_at, models))
}

/// Port of `selectClaudeCatalog` (`src/claude-catalog.mjs:28-45`): picks the file
/// with the highest embedded `fetchedAt` (never newest mtime).
pub fn select_claude_catalog(env: &HashMap<String, String>) -> Option<SelectedCatalog> {
    let home = catalog_home(env)?;
    let dir = home.join(".claude").join("cache").join("model-catalog");
    let entries = fs::read_dir(&dir).ok()?;
    let mut best: Option<SelectedCatalog> = None;
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with("-cc.json") {
            continue;
        }
        let Some((fetched_at, models)) = read_catalog_file(&entry.path()) else {
            continue;
        };
        if best.as_ref().is_none_or(|b| fetched_at > b.fetched_at) {
            best = Some(SelectedCatalog {
                file: name,
                fetched_at,
                models,
            });
        }
    }
    best
}

pub fn catalog_models(env: &HashMap<String, String>) -> Vec<Value> {
    select_claude_catalog(env)
        .map(|s| s.models)
        .unwrap_or_default()
}

/// Port of `claudeCatalogIdentity` (`src/claude-models.mjs:6-9`).
pub fn claude_catalog_identity(env: &HashMap<String, String>) -> Option<String> {
    let sel = select_claude_catalog(env)?;
    Some(format!("{}@{}", sel.file, sel.fetched_at))
}

/// Port of `readClaudeCatalog` (`src/claude-models.mjs:11-35`).
pub fn read_claude_catalog(env: &HashMap<String, String>) -> Vec<Value> {
    let mut out = Vec::new();
    for m in catalog_models(env) {
        let Some(id) = m.get("id").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) else {
            continue;
        };
        let Some(name) = m.get("name").and_then(Value::as_str) else {
            continue;
        };
        let options: Vec<&Value> = m
            .get("thinking")
            .and_then(|t| t.get("effort_options"))
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter(|o| {
                        o.get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty())
                    })
                    .collect()
            })
            .unwrap_or_default();
        let efforts: Vec<String> = options
            .iter()
            .filter_map(|o| o.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let default_effort = options.iter().find_map(|o| {
            (o.get("badge")
                .and_then(|b| b.get("message"))
                .and_then(Value::as_str)
                == Some("Default"))
            .then(|| o.get("id").and_then(Value::as_str).map(str::to_string))
            .flatten()
        });
        let mut row = json!({
            "provider": "claude",
            "runner": "claude",
            "model": id,
            "displayName": name,
        });
        if !efforts.is_empty() {
            row["efforts"] = json!(efforts);
        }
        if let Some(def) = default_effort {
            row["defaultEffort"] = Value::String(def);
        }
        out.push(row);
    }
    out
}

pub fn strip_model_suffix(model: &str) -> &str {
    let s = model.strip_suffix("[1m]").unwrap_or(model);
    if s.len() > 9 {
        let tail = &s[s.len() - 9..];
        if tail.starts_with('-') && tail[1..].bytes().all(|b| b.is_ascii_digit()) {
            return &s[..s.len() - 9];
        }
    }
    s
}

/// Port of `maxInputTokens` (`src/claude-catalog.mjs:58-67`).
pub fn max_input_tokens(rows: &[Value], model: &str) -> Option<u64> {
    if model.is_empty() {
        return None;
    }
    let ids: Vec<(&str, &Value)> = rows
        .iter()
        .filter_map(|r| {
            r.get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|id| (id, r))
        })
        .collect();
    let wanted = strip_model_suffix(model);
    let found = ids
        .iter()
        .find(|(id, _)| *id == model)
        .or_else(|| ids.iter().find(|(id, _)| strip_model_suffix(id) == wanted))
        .or_else(|| {
            ids.iter()
                .filter(|(id, _)| model.contains(*id))
                .max_by_key(|(id, _)| id.len())
        })
        .map(|(_, r)| *r)?;
    found
        .get("runtime")
        .and_then(|rt| rt.get("max_input_tokens"))
        .and_then(Value::as_u64)
        .filter(|&n| n > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selects_highest_fetched_at_not_newest_mtime() {
        let root = std::env::temp_dir().join(format!("swarm-cat-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let dir = root.join(".claude").join("cache").join("model-catalog");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("a-cc.json"),
            json!({
                "fetchedAt": 2000,
                "catalog": { "config": { "models": [{ "id": "claude-new", "name": "New" }] } }
            })
            .to_string(),
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(
            dir.join("b-cc.json"),
            json!({
                "fetchedAt": 1000,
                "catalog": { "config": { "models": [{ "id": "claude-old", "name": "Old" }] } }
            })
            .to_string(),
        )
        .unwrap();
        let mut env = HashMap::new();
        env.insert("HOME".to_string(), root.to_string_lossy().into_owned());
        let sel = select_claude_catalog(&env).unwrap();
        assert_eq!(sel.file, "a-cc.json");
        assert_eq!(sel.fetched_at, 2000);
        let _ = fs::remove_dir_all(&root);
    }
}
