use serde_json::Value;
use std::collections::HashMap;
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

/// Expand `{{result:<id>}}`, `{{resultPath:<id>}}`, `{{dep.<id>.output}}`, `{{dep.<id>.json.<path>}}`,
/// `{{dep.<id>.branch}}`, and `{{dep.<id>.ok}}` in a single pass so substituted text is never
/// re-interpolated (`src/scheduler/run-task.mjs:59`).
pub fn substitute_templates(
    template: &str,
    dep_results: &HashMap<String, Value>,
    results_dir: Option<&Path>,
) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 2..];
        let Some(close) = after_open.find("}}") else {
            out.push_str(&rest[open..]);
            return out;
        };
        let token = &after_open[..close];
        if let Some(val) = resolve_template_token(token, dep_results, results_dir) {
            out.push_str(&val);
        } else {
            out.push_str("{{");
            out.push_str(token);
            out.push_str("}}");
        }
        rest = &after_open[close + 2..];
    }
    out.push_str(rest);
    out
}

fn resolve_template_token(
    token: &str,
    dep_results: &HashMap<String, Value>,
    results_dir: Option<&Path>,
) -> Option<String> {
    if let Some(id) = token.strip_prefix("result:").or_else(|| token.strip_prefix("result.")) {
        return dep_results.get(id)?.get("output").and_then(Value::as_str).map(str::to_string);
    }
    if let Some(id) = token.strip_prefix("resultPath:") {
        let rdir = results_dir?;
        if dep_results.contains_key(id) {
            return Some(
                crate::results::store::result_path(rdir, id)
                    .to_string_lossy()
                    .replace('\\', "/"),
            );
        }
        return None;
    }
    let dep = token.strip_prefix("dep.")?;
    let (id, field) = dep.split_once('.')?;
    let res = dep_results.get(id)?;
    match field {
        "output" => res.get("output").and_then(Value::as_str).map(str::to_string),
        "branch" => res.get("branch").and_then(Value::as_str).map(str::to_string),
        "ok" => res.get("ok").and_then(Value::as_bool).map(|b| b.to_string()),
        _ => {
            let key = field.strip_prefix("json.")?;
            let v = res.get("outputJson")?.get(key)?;
            Some(match v {
                Value::String(s) => s.clone(),
                other => crate::json::to_string_js(other),
            })
        }
    }
}

pub fn decode_utf8_capped(bytes: &[u8]) -> String {
    let mut end = bytes.len();
    for back in 0..=3.min(end) {
        if std::str::from_utf8(&bytes[..end - back]).is_ok() {
            end -= back;
            break;
        }
    }
    String::from_utf8_lossy(&bytes[..end]).into_owned()
}

pub fn matches_any_pattern(text: &str, patterns: &[String]) -> bool {
    let lower = text.to_ascii_lowercase();
    patterns
        .iter()
        .any(|p| !p.is_empty() && lower.contains(&p.to_ascii_lowercase()))
}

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
