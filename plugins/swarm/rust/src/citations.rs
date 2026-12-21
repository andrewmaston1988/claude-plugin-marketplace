use regex::Regex;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::paths::resolve_from;

const DRIFT_WINDOW: &[isize] = &[-1, 1, -2, 2];
const MAX_ERROR_LINES: usize = 10;

fn norm_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CitationRef {
    pub path: String,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchemaCitation {
    pub path: String,
    pub file: String,
    pub line: i64,
    pub quote: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CitationDrift {
    pub path: String,
    pub line: i64,
    pub matched_line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CitationRefutation {
    pub path: String,
    pub file: String,
    pub line: i64,
    pub quote: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CitationVerdict {
    pub path: String,
    pub status: &'static str,
    pub matched_line: Option<usize>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CitationVerification {
    pub checked: usize,
    pub drifted: Vec<CitationDrift>,
    pub refuted: Vec<CitationRefutation>,
    pub verdicts: Vec<CitationVerdict>,
}

impl CitationVerification {
    pub fn to_stamp(&self) -> Value {
        json!({
            "checked": self.checked,
            "drifted": self.drifted.iter().map(|d| json!({
                "path": d.path,
                "line": d.line,
                "matchedLine": d.matched_line,
            })).collect::<Vec<_>>(),
            "refuted": self.refuted.iter().map(|r| json!({
                "path": r.path,
                "file": r.file,
                "line": r.line,
                "quote": r.quote,
                "reason": r.reason,
            })).collect::<Vec<_>>(),
        })
    }
}

fn cite_ref_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\b([\w./-]+\.[A-Za-z]{1,5}):(\d+)\b").unwrap())
}

fn collect_citations(val: &Value, out: &mut Vec<CitationRef>) {
    match val {
        Value::String(s) => {
            for caps in cite_ref_re().captures_iter(s) {
                if let Ok(line) = caps[2].parse::<usize>() {
                    out.push(CitationRef {
                        path: caps[1].to_string(),
                        line,
                    });
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_citations(item, out);
            }
        }
        Value::Object(map) => {
            if let (Some(f), Some(l)) = (
                map.get("file").and_then(Value::as_str),
                map.get("line").and_then(Value::as_u64),
            ) {
                out.push(CitationRef {
                    path: f.to_string(),
                    line: l as usize,
                });
                return;
            }
            for v in map.values() {
                collect_citations(v, out);
            }
        }
        _ => {}
    }
}

pub fn extract_citations(val: &Value) -> Vec<CitationRef> {
    let mut out = Vec::new();
    collect_citations(val, &mut out);
    out
}

/// Port of `isCitationSchema(schema)` (`src/citations.mjs:22-30`).
pub fn is_citation_schema(schema: &Value) -> bool {
    let Some(obj) = schema.as_object() else {
        return false;
    };
    let Some(props) = obj.get("properties").and_then(Value::as_object) else {
        return false;
    };
    let Some(req) = obj.get("required").and_then(Value::as_array) else {
        return false;
    };
    let has_req = |k: &str| req.iter().any(|v| v.as_str() == Some(k));
    if !has_req("file") || !has_req("line") || !has_req("quote") {
        return false;
    }
    let prop_type = |k: &str| props.get(k).and_then(|p| p.get("type")).and_then(Value::as_str);
    prop_type("file") == Some("string")
        && matches!(prop_type("line"), Some("integer" | "number"))
        && prop_type("quote") == Some("string")
}

/// Port of `citationPaths(schema, path = "output")` (`src/citations.mjs:33-44`).
pub fn citation_paths(schema: &Value, path: &str) -> Vec<String> {
    let Some(obj) = schema.as_object() else {
        return Vec::new();
    };
    if is_citation_schema(schema) {
        return vec![path.to_string()];
    }
    let mut out = Vec::new();
    if let Some(props) = obj.get("properties").and_then(Value::as_object) {
        for (name, sub) in props {
            out.extend(citation_paths(sub, &format!("{path}.{name}")));
        }
    }
    if let Some(items) = obj.get("items").filter(|v| v.is_object()) {
        out.extend(citation_paths(items, &format!("{path}[]")));
    }
    out
}

/// Port of `extractCitations(value, schema, path = "output")` (`src/citations.mjs:49-62`).
pub fn extract_schema_citations(value: &Value, schema: &Value, path: &str) -> Vec<SchemaCitation> {
    if !schema.is_object() {
        return Vec::new();
    }
    if is_citation_schema(schema)
        && let Some(obj) = value.as_object()
    {
        let file = obj
            .get("file")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let line = obj
            .get("line")
            .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| if f.fract() == 0.0 { f as i64 } else { -1 })))
            .unwrap_or(0);
        let quote = obj
            .get("quote")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        return vec![SchemaCitation {
            path: path.to_string(),
            file,
            line,
            quote,
        }];
    }
    let mut out = Vec::new();
    if let (Some(v_obj), Some(props)) = (
        value.as_object(),
        schema.get("properties").and_then(Value::as_object),
    ) {
        for (name, sub) in props {
            if let Some(child) = v_obj.get(name) {
                out.extend(extract_schema_citations(child, sub, &format!("{path}.{name}")));
            }
        }
    }
    if let (Some(arr), Some(items)) = (
        value.as_array(),
        schema.get("items").filter(|v| v.is_object()),
    ) {
        for (i, el) in arr.iter().enumerate() {
            out.extend(extract_schema_citations(el, items, &format!("{path}[{i}]")));
        }
    }
    out
}

/// Port of `verifyCitations` (`src/citations.mjs:67-88`).
pub fn verify_citations(citations: &[SchemaCitation], cwds: &[&Path]) -> CitationVerification {
    let mut seen = HashSet::new();
    let mut roots: Vec<PathBuf> = Vec::new();
    for c in cwds {
        let r = resolve_from(c, ".");
        let key = r.to_string_lossy().into_owned();
        if seen.insert(key) {
            roots.push(r);
        }
    }
    let mut out = CitationVerification::default();
    for c in citations {
        let v = verify_one(c, &roots);
        match v.status {
            "refuted" => {
                let reason = v.reason.clone().unwrap_or_default();
                out.refuted.push(CitationRefutation {
                    path: c.path.clone(),
                    file: c.file.clone(),
                    line: c.line,
                    quote: c.quote.clone(),
                    reason,
                });
            }
            "drift" => {
                out.checked += 1;
                if let Some(ml) = v.matched_line {
                    out.drifted.push(CitationDrift {
                        path: c.path.clone(),
                        line: c.line,
                        matched_line: ml,
                    });
                }
            }
            _ => {
                out.checked += 1;
            }
        }
        out.verdicts.push(v);
    }
    out
}

fn verify_one(c: &SchemaCitation, roots: &[PathBuf]) -> CitationVerdict {
    let refute = |reason: String| CitationVerdict {
        path: c.path.clone(),
        status: "refuted",
        matched_line: None,
        reason: Some(reason),
    };
    let mut inside = false;
    let mut content: Option<String> = None;
    for root in roots {
        let abs = resolve_from(root, &c.file);
        if !crate::roots::is_under_root(&abs.to_string_lossy(), &root.to_string_lossy()) {
            continue;
        }
        inside = true;
        match fs::read_to_string(&abs) {
            Ok(text) => {
                content = Some(text);
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return refute(format!("cannot read {} ({e})", c.file)),
        }
    }
    if !inside {
        return refute(format!("cites a file outside the task's cwd: {}", c.file));
    }
    let Some(text) = content else {
        return refute(format!("{} does not exist under the task's cwd", c.file));
    };

    let mut lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let n = lines.len();
    if c.line < 1 || (c.line as usize) > n {
        let unit = if n == 1 { "line" } else { "lines" };
        return refute(format!("{}: file has {n} {unit} — cited line {}", c.file, c.line));
    }

    let first_line = c.quote.split('\n').next().unwrap_or("");
    let q = norm_ws(first_line);
    if q.is_empty() {
        return refute("quote is empty — cite the actual source line".to_string());
    }
    let match_at = |ln: isize| -> bool {
        if ln < 1 || (ln as usize) > n {
            return false;
        }
        norm_ws(lines[(ln as usize) - 1]).contains(&q)
    };
    let cited = c.line as isize;
    if match_at(cited) {
        return CitationVerdict {
            path: c.path.clone(),
            status: "verified",
            matched_line: None,
            reason: None,
        };
    }
    for &off in DRIFT_WINDOW {
        let cand = cited + off;
        if match_at(cand) {
            return CitationVerdict {
                path: c.path.clone(),
                status: "drift",
                matched_line: Some(cand as usize),
                reason: None,
            };
        }
    }
    refute(format!(
        "quote not found in {} at line {} (searched ±2)",
        c.file, c.line
    ))
}

/// Port of `annotateCitations` (`src/citations.mjs:93-97`): stamps each citation object
/// in `value` with `"citation": "verified" | "drift" | "refuted"` in place.
pub fn annotate_citations(value: &mut Value, schema: &Value, verdicts: &[CitationVerdict]) {
    let by_path: std::collections::HashMap<&str, &str> = verdicts
        .iter()
        .map(|v| (v.path.as_str(), v.status))
        .collect();
    annotate_walk(value, schema, "output", &by_path);
}

fn annotate_walk(
    value: &mut Value,
    schema: &Value,
    path: &str,
    by_path: &std::collections::HashMap<&str, &str>,
) {
    if !schema.is_object() {
        return;
    }
    if is_citation_schema(schema)
        && let Some(obj) = value.as_object_mut()
    {
        if let Some(&status) = by_path.get(path) {
            obj.insert("citation".to_string(), Value::String(status.to_string()));
        }
        return;
    }
    if let (Some(v_obj), Some(props)) = (
        value.as_object_mut(),
        schema.get("properties").and_then(Value::as_object),
    ) {
        for (name, sub) in props {
            if let Some(child) = v_obj.get_mut(name) {
                annotate_walk(child, sub, &format!("{path}.{name}"), by_path);
            }
        }
    }
    if let (Some(arr), Some(items)) = (
        value.as_array_mut(),
        schema.get("items").filter(|v| v.is_object()),
    ) {
        for (i, el) in arr.iter_mut().enumerate() {
            annotate_walk(el, items, &format!("{path}[{i}]"), by_path);
        }
    }
}

/// Port of `citationErrorLines` (`src/citations.mjs:131-136`).
pub fn citation_error_lines(refuted: &[CitationRefutation]) -> Vec<String> {
    let mut lines: Vec<String> = refuted
        .iter()
        .take(MAX_ERROR_LINES)
        .map(|r| {
            format!(
                "{}: {} — correct the citation or withdraw the claim",
                r.path, r.reason
            )
        })
        .collect();
    if refuted.len() > MAX_ERROR_LINES {
        lines.push(format!("…and {} more", refuted.len() - MAX_ERROR_LINES));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finds_nested_citation_paths_matching_js() {
        let schema = json!({
            "type": "object",
            "properties": {
                "findings": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["file", "line", "quote"],
                        "properties": {
                            "file": { "type": "string" },
                            "line": { "type": "integer" },
                            "quote": { "type": "string" }
                        }
                    }
                }
            }
        });
        assert_eq!(citation_paths(&schema, "output"), vec!["output.findings[]"]);
    }
}

#[cfg(test)]
#[path = "citations_tests.rs"]
mod extra_tests;
