use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::jsonl::parse_json_object_line;
use crate::roots::normalize_for_compare;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadSpan {
    pub path: String,
    pub start: usize,
    pub end: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoverageReport {
    pub status: &'static str,
    pub required: usize,
    pub read: usize,
    pub missed: Vec<String>,
    pub missed_items: usize,
    pub uncoverable: Vec<String>,
}

impl CoverageReport {
    pub fn to_stamp(&self) -> Value {
        json!({
            "status": self.status,
            "required": self.required,
            "read": self.read,
            "missed": self.missed,
            "missedItems": self.missed_items,
            "uncoverable": self.uncoverable,
        })
    }
}

/// Extract file read calls from a leaf transcript (`src/coverage.mjs:parseReadCalls`).
pub fn parse_read_calls(transcript: &str, base_dir: &Path) -> Vec<ReadSpan> {
    let mut spans = Vec::new();
    for line in transcript.lines() {
        let Some(evt) = parse_json_object_line(line) else {
            continue;
        };
        // Claude stream-json assistant tool_use Read
        if evt.get("type").and_then(Value::as_str) == Some("assistant")
            && let Some(blocks) = evt
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
        {
            for b in blocks {
                if b.get("type").and_then(Value::as_str) == Some("tool_use")
                    && b.get("name").and_then(Value::as_str) == Some("Read")
                    && let Some(inp) = b.get("input").and_then(Value::as_object)
                    && let Some(fp) = inp.get("file_path").and_then(Value::as_str)
                {
                    let offset = inp.get("offset").and_then(Value::as_u64).unwrap_or(1) as usize;
                    let limit = inp.get("limit").and_then(Value::as_u64).map(|l| l as usize);
                    let end = limit.map(|l| offset.saturating_add(l).saturating_sub(1));
                    let resolved = if Path::new(fp).is_absolute() {
                        fp.to_string()
                    } else {
                        base_dir.join(fp).to_string_lossy().into_owned()
                    };
                    spans.push(ReadSpan {
                        path: resolved,
                        start: offset.max(1),
                        end,
                    });
                }
            }
        }
        // Antigravity tool step read_file
        if evt.get("event").and_then(Value::as_str) == Some("step_update")
            && let Some(su) = evt.get("step_update")
            && su.get("step_type").and_then(Value::as_str) == Some("tool")
            && su.get("tool_name").and_then(Value::as_str) == Some("read_file")
            && let Some(params) = su
                .get("tool_info")
                .and_then(|ti| ti.get("parameters"))
                .and_then(Value::as_object)
            && let Some(fp) = params
                .get("Path")
                .or_else(|| params.get("path"))
                .and_then(Value::as_str)
        {
            let start = params
                .get("StartLine")
                .and_then(Value::as_u64)
                .unwrap_or(1) as usize;
            let end = params
                .get("EndLine")
                .and_then(Value::as_u64)
                .map(|e| e as usize);
            spans.push(ReadSpan {
                path: fp.to_string(),
                start: start.max(1),
                end,
            });
        }
    }
    spans
}

fn parse_must_read_entry(entry: &Value) -> Option<(String, Option<(usize, usize)>)> {
    if let Some(s) = entry.as_str() {
        return Some((s.to_string(), None));
    }
    let obj = entry.as_object()?;
    let path = obj.get("path").and_then(Value::as_str)?.to_string();
    let range = match (
        obj.get("start").and_then(Value::as_u64),
        obj.get("end").and_then(Value::as_u64),
    ) {
        (Some(s), Some(e)) => Some((s as usize, e as usize)),
        _ => None,
    };
    Some((path, range))
}

fn span_covers(spans: &[&ReadSpan], req_start: usize, req_end: usize) -> bool {
    let mut covered: Vec<(usize, usize)> = spans
        .iter()
        .map(|s| (s.start, s.end.unwrap_or(usize::MAX)))
        .collect();
    covered.sort_by_key(|&(s, _)| s);
    let mut cursor = req_start;
    for (s, e) in covered {
        if s > cursor {
            return false;
        }
        if e >= cursor {
            if e >= req_end {
                return true;
            }
            cursor = e.saturating_add(1);
        }
    }
    false
}

/// Port of `computeCoverage` (`src/coverage.mjs`).
pub fn compute_coverage(
    must_read: &[Value],
    read_spans: &[ReadSpan],
    base_dir: &Path,
) -> CoverageReport {
    let mut by_key: HashMap<String, Vec<&ReadSpan>> = HashMap::new();
    for s in read_spans {
        by_key
            .entry(normalize_for_compare(&s.path))
            .or_default()
            .push(s);
    }

    let mut required = 0usize;
    let mut read_ok = 0usize;
    let mut missed = Vec::new();
    let mut uncoverable = Vec::new();

    for entry in must_read {
        let Some((raw_path, range)) = parse_must_read_entry(entry) else {
            continue;
        };
        required += 1;
        let full = if Path::new(&raw_path).is_absolute() {
            Path::new(&raw_path).to_path_buf()
        } else {
            base_dir.join(&raw_path)
        };
        if !full.exists() {
            uncoverable.push(raw_path);
            continue;
        }
        let key = normalize_for_compare(&full.to_string_lossy());
        let spans = by_key.get(&key).map(Vec::as_slice).unwrap_or(&[]);
        let (req_start, req_end) = match range {
            Some((s, e)) => (s.max(1), e.max(s.max(1))),
            None => {
                let line_count = fs::read_to_string(&full)
                    .map(|t| t.lines().count().max(1))
                    .unwrap_or(1);
                (1, line_count)
            }
        };
        if span_covers(spans, req_start, req_end) {
            read_ok += 1;
        } else {
            let label = match range {
                Some((s, e)) => format!("{raw_path}:{s}-{e}"),
                None => raw_path,
            };
            missed.push(label);
        }
    }

    let missed_items = missed.len();
    let status = if missed_items == 0 { "complete" } else { "incomplete" };
    CoverageReport {
        status,
        required,
        read: read_ok,
        missed,
        missed_items,
        uncoverable,
    }
}

pub fn coverage_retry_block(cov: &CoverageReport) -> String {
    if cov.missed.is_empty() {
        return String::new();
    }
    let items: Vec<String> = cov.missed.iter().map(|m| format!("  - {m}")).collect();
    format!(
        "You did not read all required files/ranges:\n{}\nRead the missing ranges and update your answer.",
        items.join("\n")
    )
}
