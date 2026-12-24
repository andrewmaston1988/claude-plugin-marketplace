use serde_json::Value;
use std::collections::HashMap;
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
    let Some(strict) = strict_schema(schema) else {
        return Err("schema cannot be expressed as a strict object schema".to_string());
    };
    let path = results_dir.join(format!("{task_id}.schema.json"));
    let body = crate::json::to_pretty_js(&strict);
    crate::results::lock::with_engine_mutation(results_dir, true, || {
        crate::fsx::write_text_atomic(&path, &body)
            .map_err(|e| crate::results::lock::LockError::Io(e.to_string()))
    })
    .map_err(|e| format!("write schema file: {e}"))?;
    Ok(path)
}

fn strip_markdown_fence(s: &str) -> &str {
    // Match first ```[json]\n...\n``` block anywhere inside prose (`src/scheduler/reask-file.mjs:12-22`).
    let Some(start) = s.find("```") else {
        return s;
    };
    let after_open = &s[start + 3..];
    let Some(nl) = after_open.find('\n') else {
        return s;
    };
    let body = &after_open[nl + 1..];
    let Some(end) = body.find("```") else {
        return s;
    };
    body[..end].trim()
}

/// An expanded prompt and every dep whose inlined answer was cut to fit `cap`.
#[derive(Debug, Default)]
pub struct Substitution {
    pub text: String,
    pub truncations: Vec<Value>,
}

/// Expand `{{result:<id>}}`, `{{resultPath:<id>}}`, `{{dep.<id>.output}}`, `{{dep.<id>.json.<path>}}`,
/// `{{dep.<id>.branch}}`, and `{{dep.<id>.ok}}` in a single pass so substituted text is never
/// re-interpolated (`src/scheduler/run-task.mjs:59`). A cut is never silent: the caller reports
/// it, because a verifier fed a prefix of its finder's findings would report the rest as checked.
pub fn substitute_templates(
    template: &str,
    dep_results: &HashMap<String, Value>,
    results_dir: Option<&Path>,
    cap: usize,
) -> Substitution {
    let mut out = String::with_capacity(template.len());
    let mut truncations = Vec::new();
    let mut rest = template;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after_open = &rest[open + 2..];
        let Some(close) = after_open.find("}}") else {
            rest = &rest[open..];
            break;
        };
        let token = &after_open[..close];
        if let Some(val) = resolve_template_token(token, dep_results, results_dir) {
            if let Some(id) = inlined_answer_of(token)
                && val.chars().count() > cap
            {
                let kept: String = val.chars().take(cap).collect();
                truncations.push(serde_json::json!({
                    "depId": id,
                    "token": token,
                    "kept": kept.chars().count(),
                    "total": val.chars().count(),
                }));
                out.push_str(&kept);
                rest = &after_open[close + 2..];
                continue;
            }
            out.push_str(&val);
        } else {
            out.push_str("{{");
            out.push_str(token);
            out.push_str("}}");
        }
        rest = &after_open[close + 2..];
    }
    out.push_str(rest);
    Substitution {
        text: out,
        truncations,
    }
}

/// An item's own `{{` is escaped with this token, which the single pass turns back into `{{`
/// after it has moved past, so text taken from an item is never expanded.
pub const ITEM_OPEN_TOKEN: &str = "swarm:open";

/// The dependency whose whole answer `token` pastes in; every spelling of that is capped.
fn inlined_answer_of(token: &str) -> Option<&str> {
    token.strip_prefix("result:").or_else(|| token.strip_prefix("result.")).or_else(|| {
        let (id, field) = token.strip_prefix("dep.")?.split_once('.')?;
        (field == "output").then_some(id)
    })
}

fn resolve_template_token(
    token: &str,
    dep_results: &HashMap<String, Value>,
    results_dir: Option<&Path>,
) -> Option<String> {
    if token == ITEM_OPEN_TOKEN {
        return Some("{{".to_string());
    }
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

pub use crate::scheduler::classify::{
    config_patterns, matches_any_pattern, matches_quota, matches_rate_limit, parse_quota_reset,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn write_schema_file_omits_file_when_strict_schema_is_unexpressible() {
        let tmp = swarm_temp_dir("reask-schema-").unwrap();
        let non_obj = json!({ "type": "array", "items": { "type": "string" } });
        let res = write_schema_file(&tmp, "arr_task", &non_obj);
        assert!(res.is_err() && !tmp.join("arr_task.schema.json").exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn reask_extracts_fenced_json_inside_prose() {
        let prose = "Here is the requested JSON:\n```json\n{\"items\": [1, 2], \"ok\": true}\n```\nHope that helps!";
        let val = parse_json_detailed(prose).value.expect("fenced JSON inside prose must parse");
        assert_eq!(val["ok"], json!(true));
        assert_eq!(val["items"], json!([1, 2]));
    }

    #[test]
    fn substitute_templates_restores_the_item_open_token_without_rescanning() {
        let deps = HashMap::from([(
            "a".to_string(),
            json!({ "output": "SUBSTITUTED" }),
        )]);
        let out = substitute_templates("x {{swarm:open}}result:a}} y", &deps, None, 4000);
        assert_eq!(out.text, "x {{result:a}} y");
        assert!(out.truncations.is_empty());
    }

    #[test]
    fn an_unclosed_template_is_kept_once() {
        let out = substitute_templates("do {{ this", &HashMap::new(), None, 4000);
        assert_eq!(out.text, "do {{ this");
    }

    #[test]
    fn both_spellings_of_a_dependency_answer_are_capped_and_reported() {
        let deps = HashMap::from([("a".to_string(), json!({ "output": "0123456789" }))]);
        for token in ["result:a", "dep.a.output"] {
            let out = substitute_templates(&format!("{{{{{token}}}}}"), &deps, None, 4);
            assert_eq!(out.text, "0123", "{token}");
            assert_eq!(out.truncations, vec![json!({ "depId": "a", "token": token, "kept": 4, "total": 10 })]);
        }
    }

    #[test]
    fn matches_any_pattern_is_case_insensitive() {
        let pats = vec!["rate limit".to_string(), "429".to_string()];
        assert!(matches_any_pattern("HTTP 429 Too Many Requests", &pats));
        assert!(matches_any_pattern("RATE LIMIT exceeded", &pats));
        assert!(!matches_any_pattern("all good", &pats));
    }
}
