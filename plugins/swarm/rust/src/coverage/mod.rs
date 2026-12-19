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
        // Cursor stream-json tool_call readToolCall
        if evt.get("type").and_then(Value::as_str) == Some("tool_call")
            && let Some(args) = evt
                .get("tool_call")
                .and_then(|tc| tc.get("readToolCall"))
                .and_then(|rc| rc.get("args"))
                .and_then(Value::as_object)
            && let Some(fp) = args.get("path").and_then(Value::as_str)
        {
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(1) as usize;
            let limit = args.get("limit").and_then(Value::as_u64).map(|l| l as usize);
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
        // Codex item.completed command_execution reading files via known read commands (exit_code == 0 only)
        if evt.get("type").and_then(Value::as_str) == Some("item.completed")
            && let Some(item) = evt.get("item")
            && item.get("type").and_then(Value::as_str) == Some("command_execution")
            && item.get("exit_code").and_then(Value::as_i64) == Some(0)
            && let Some(cmd) = item.get("command").and_then(Value::as_str)
        {
            extract_codex_read_spans(cmd, base_dir, &mut spans);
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

fn extract_codex_read_spans(cmd: &str, base_dir: &Path, spans: &mut Vec<ReadSpan>) {
    // Strip outer shell wrapper like `bash -lc "..."` or `sh -c '...'` if present.
    let inner = strip_shell_wrapper(cmd.trim());
    // Strip benign stream merges (`2>&1`) before checking for pipes/redirects/chains.
    let cleaned_inner = inner.replace("2>&1", "");
    for segment in split_codex_statements(&cleaned_inner) {
        let stmt = segment.trim();
        // Reject pipes, output redirects, and `||` fallbacks (mirrors `coverage-codex.mjs:271`).
        if stmt.is_empty() || stmt.contains('|') || stmt.contains('>') {
            continue;
        }
        if let Some(span) = parse_codex_read_statement(stmt, base_dir) {
            spans.push(span);
        }
    }
}

fn split_codex_statements(payload: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = payload.chars().peekable();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
            cur.push(ch);
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            cur.push(ch);
        } else if ch == ';' || ch == '\n' {
            out.push(std::mem::take(&mut cur));
        } else if ch == '&' && chars.peek() == Some(&'&') {
            chars.next();
            out.push(std::mem::take(&mut cur));
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn parse_codex_read_statement(stmt: &str, base_dir: &Path) -> Option<ReadSpan> {
    let toks = crate::process::split_command(&stmt.replace('\'', "\""));
    if toks.len() < 2 {
        return None;
    }
    let bin = Path::new(&toks[0])
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&toks[0])
        .to_ascii_lowercase();
    let rest = &toks[1..];
    let first_path = |skip: &[usize]| -> Option<&str> {
        rest.iter()
            .enumerate()
            .find(|(i, t)| !skip.contains(i) && !t.starts_with('-'))
            .map(|(_, t)| t.as_str())
    };
    let (raw_path, start, end) = match bin.as_str() {
        "sed" => {
            let idx = rest.iter().position(|t| t == "-n")?;
            let expr = rest.get(idx + 1)?;
            let range_str = expr.strip_suffix('p')?;
            let (a_s, b_s) = range_str.split_once(',')?;
            let a = a_s.parse::<usize>().ok()?;
            let b = b_s.parse::<usize>().ok()?;
            if a == 0 || b < a {
                return None;
            }
            (first_path(&[idx, idx + 1])?, a, Some(b))
        }
        "head" => {
            let idx = rest.iter().position(|t| t == "-n")?;
            let n = rest.get(idx + 1)?.parse::<usize>().ok()?;
            if n == 0 {
                return None;
            }
            (first_path(&[idx, idx + 1])?, 1, Some(n))
        }
        "get-content" => {
            if let Some(idx) = rest.iter().position(|t| t.eq_ignore_ascii_case("-totalcount")) {
                let n = rest.get(idx + 1)?.parse::<usize>().ok()?;
                if n == 0 {
                    return None;
                }
                (first_path(&[idx, idx + 1])?, 1, Some(n))
            } else {
                if rest.iter().any(|t| {
                    matches!(
                        t.to_ascii_lowercase().as_str(),
                        "-head" | "-tail" | "-first" | "-last"
                    )
                }) {
                    return None;
                }
                (first_path(&[])?, 1, None)
            }
        }
        "cat" | "type" => (first_path(&[])?, 1, None),
        _ => return None,
    };
    let candidate = if Path::new(raw_path).is_absolute() {
        Path::new(raw_path).to_path_buf()
    } else {
        base_dir.join(raw_path)
    };
    if !candidate.is_file() {
        return None;
    }
    Some(ReadSpan {
        path: candidate.to_string_lossy().into_owned(),
        start,
        end,
    })
}

fn strip_shell_wrapper(cmd: &str) -> &str {
    for prefix in ["bash -lc ", "bash -c ", "sh -lc ", "sh -c ", "/bin/bash -lc ", "/bin/sh -c "] {
        if let Some(rest) = cmd.strip_prefix(prefix) {
            let trimmed = rest.trim();
            if (trimmed.starts_with('"') && trimmed.ends_with('"'))
                || (trimmed.starts_with('\'') && trimmed.ends_with('\''))
            {
                return &trimmed[1..trimmed.len().saturating_sub(1)];
            }
            return trimmed;
        }
    }
    cmd
}

fn parse_must_read_entries(entry: &Value) -> Vec<(String, Option<(usize, usize)>)> {
    if let Some(s) = entry.as_str() {
        return vec![(s.to_string(), None)];
    }
    let Some(obj) = entry.as_object() else {
        return Vec::new();
    };
    let Some(path) = obj.get("path").and_then(Value::as_str) else {
        return Vec::new();
    };
    if let Some(lines) = obj.get("lines").and_then(Value::as_array) {
        let mut out = Vec::new();
        for pair in lines {
            if let Some(arr) = pair.as_array()
                && arr.len() >= 2
                && let (Some(a), Some(b)) = (arr[0].as_u64(), arr[1].as_u64())
            {
                out.push((path.to_string(), Some((a as usize, b as usize))));
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    let range = match (
        obj.get("start").and_then(Value::as_u64),
        obj.get("end").and_then(Value::as_u64),
    ) {
        (Some(s), Some(e)) => Some((s as usize, e as usize)),
        _ => None,
    };
    vec![(path.to_string(), range)]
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

fn expand_must_read_entries(must_read: &[Value], base_dir: &Path) -> Vec<(String, Option<(usize, usize)>)> {
    let mut out = Vec::new();
    for entry in must_read {
        if let Some(idx_path) = entry.get("index").and_then(Value::as_str) {
            let lane = entry.get("lane").and_then(Value::as_u64).map(|l| l as usize);
            let full_idx = if Path::new(idx_path).is_absolute() {
                Path::new(idx_path).to_path_buf()
            } else {
                base_dir.join(idx_path)
            };
            let idx_dir = full_idx.parent().unwrap_or(base_dir);
            if let Ok(text) = fs::read_to_string(&full_idx)
                && let Ok(val) = serde_json::from_str::<Value>(&text)
                && let Some(arr) = val
                    .get("entries")
                    .or_else(|| val.get("files"))
                    .and_then(Value::as_array)
            {
                let subset: Vec<&Value> = if let Some(lane_idx) = lane {
                    let Some(lane_indices) = val
                        .get("lanes")
                        .and_then(Value::as_array)
                        .and_then(|ls| ls.get(lane_idx))
                        .and_then(Value::as_array)
                    else {
                        out.push((format!("{idx_path} (lane {lane_idx} out of range)"), None));
                        continue;
                    };
                    lane_indices
                        .iter()
                        .filter_map(|i| i.as_u64().and_then(|idx| arr.get(idx as usize)))
                        .collect()
                } else {
                    arr.iter().collect()
                };
                for item in subset {
                    if item.get("index").is_some() {
                        let nested = item.get("index").and_then(Value::as_str).unwrap_or("nested");
                        out.push((format!("{nested} (nested index)"), None));
                        continue;
                    }
                    for (p, r) in parse_must_read_entries(item) {
                        let resolved = if Path::new(&p).is_absolute() {
                            p
                        } else {
                            idx_dir.join(&p).to_string_lossy().into_owned()
                        };
                        out.push((resolved, r));
                    }
                }
                continue;
            }
            out.push((idx_path.to_string(), None));
            continue;
        }
        out.extend(parse_must_read_entries(entry));
    }
    out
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

    for (raw_path, range) in expand_must_read_entries(must_read, base_dir) {
        required += 1;
        let full = if Path::new(&raw_path).is_absolute() {
            Path::new(&raw_path).to_path_buf()
        } else {
            base_dir.join(&raw_path)
        };
        if !full.exists() {
            uncoverable.push(raw_path.clone());
            missed.push(raw_path);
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
