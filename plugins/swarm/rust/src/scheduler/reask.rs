use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

use crate::native_schema::strict_schema;

#[derive(Debug, Clone)]
pub struct ParsedJson {
    pub value: Option<Value>,
    pub error: Option<String>,
}

/// Extract a JSON object/array/primitive from raw leaf output, stripping a single markdown
/// code fence if present (`src/scheduler/reask-file.mjs:parseJsonDetailed`).
pub fn parse_json_detailed(raw: &str) -> ParsedJson {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return ParsedJson {
            value: None,
            error: Some("empty output".to_string()),
        };
    }
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return ParsedJson {
            value: Some(v),
            error: None,
        };
    }
    let unfenced = strip_markdown_fence(trimmed);
    match serde_json::from_str::<Value>(unfenced) {
        Ok(v) => ParsedJson {
            value: Some(v),
            error: None,
        },
        Err(e) => ParsedJson {
            value: None,
            error: Some(e.to_string()),
        },
    }
}

pub fn write_schema_file(results_dir: &Path, task_id: &str, schema: &Value) -> Result<PathBuf, String> {
    let dir = results_dir.join("results");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir results: {e}"))?;
    let path = dir.join(format!("{task_id}.schema.json"));
    let strict = strict_schema(schema);
    let body = crate::json::to_pretty_js(strict.as_ref().unwrap_or(schema));
    fs::write(&path, body).map_err(|e| format!("write schema file: {e}"))?;
    Ok(path)
}

pub fn reask_file_path(results_dir: &Path, task_id: &str) -> PathBuf {
    results_dir.join("results").join(format!("{task_id}.reask.json"))
}

pub fn write_reask_file(path: &Path, raw: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir reask parent: {e}"))?;
    }
    fs::write(path, raw).map_err(|e| format!("write reask file: {e}"))
}

pub fn read_reask_file(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok()
}

pub fn remove_reask_file(path: &Path) {
    let _ = fs::remove_file(path);
}

fn strip_markdown_fence(s: &str) -> &str {
    let Some(rest) = s.strip_prefix("```") else {
        return s;
    };
    let Some(nl) = rest.find('\n') else {
        return s;
    };
    let body = &rest[nl + 1..];
    match body.trim_end().strip_suffix("```") {
        Some(inner) => inner.trim(),
        None => s,
    }
}
