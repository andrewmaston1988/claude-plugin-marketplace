//! Cursor `mustRead` transcript parser (`readToolCall` completed events).

use serde_json::Value;
use std::path::Path;

use crate::coverage::ReadSpan;
use crate::jsonl::parse_json_object_line;
use crate::paths::resolve_from;

pub fn count_lines(content: &str) -> usize {
    if content.is_empty() {
        return 0;
    }
    let mut lines: Vec<&str> = content
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines.len()
}

/// Parse Cursor stream-json transcript for completed `readToolCall` events.
/// Returns `None` if no `system` or `assistant` event was seen (fail-closed `unparseable`).
pub fn parse_cursor_read_calls(transcript: &str, base_dir: &Path) -> Option<Vec<ReadSpan>> {
    let mut reads = Vec::new();
    let mut saw_start = false;
    for raw in transcript.lines() {
        let Some(evt) = parse_json_object_line(raw) else {
            continue;
        };
        let ev_type = evt.get("type").and_then(Value::as_str);
        if matches!(ev_type, Some("system" | "assistant")) {
            saw_start = true;
        }
        if ev_type != Some("tool_call")
            || evt.get("subtype").and_then(Value::as_str) != Some("completed")
        {
            continue;
        }
        let Some(call) = evt.get("tool_call").and_then(|tc| tc.get("readToolCall")) else {
            continue;
        };
        let Some(ok) = call
            .get("result")
            .and_then(|r| r.get("success"))
            .and_then(Value::as_object)
        else {
            continue;
        };
        if ok.get("isEmpty").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(content) = ok.get("content").and_then(Value::as_str) else {
            continue;
        };
        let args = call.get("args").and_then(Value::as_object);
        let Some(file) = ok
            .get("path")
            .and_then(Value::as_str)
            .or_else(|| args.and_then(|a| a.get("path")).and_then(Value::as_str))
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let read_range = ok.get("readRange").and_then(Value::as_object);
        let start = read_range
            .and_then(|r| r.get("startLine"))
            .and_then(Value::as_u64)
            .or_else(|| args.and_then(|a| a.get("offset")).and_then(Value::as_u64))
            .unwrap_or(1)
            .max(1) as usize;
        let ranged = args.is_some_and(|a| a.get("offset").is_some() || a.get("limit").is_some());
        let exceeded = ok.get("exceededLimit").and_then(Value::as_bool) == Some(true);
        let range_len = if ranged && !exceeded {
            match (
                read_range.and_then(|r| r.get("startLine")).and_then(Value::as_u64),
                read_range.and_then(|r| r.get("endLine")).and_then(Value::as_u64),
            ) {
                (Some(s), Some(e)) if e >= s => (e - s + 1) as usize,
                _ => 0,
            }
        } else {
            0
        };
        let limit = count_lines(content).max(range_len);
        if limit > 0 {
            let resolved = resolve_from(base_dir, file).to_string_lossy().into_owned();
            reads.push(ReadSpan {
                path: resolved,
                start,
                end: Some(start.saturating_add(limit).saturating_sub(1)),
            });
        }
    }
    saw_start.then_some(reads)
}
