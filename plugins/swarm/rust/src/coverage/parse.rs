//! Runner-scoped transcript read parsers (`claude`, `codex`, `cursor`, `antigravity`).

use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

use crate::coverage::antigravity::parse_antigravity_read_calls;
use crate::coverage::codex::extract_codex_read_spans;
use crate::coverage::cursor::parse_cursor_read_calls;
use crate::coverage::{READ_DEFAULT_LINES, ReadSpan};
use crate::jsonl::parse_json_object_line;
use crate::paths::resolve_from;

/// Parse Claude stream-json transcript requiring paired non-error `tool_result`
/// and defaulting omitted `limit` to `READ_DEFAULT_LINES` (2000).
pub fn parse_claude_read_calls(transcript: &str, base_dir: &Path) -> Option<Vec<ReadSpan>> {
    let mut pending: Vec<(Option<String>, String, usize, usize)> = Vec::new();
    let mut result_ok: HashMap<String, bool> = HashMap::new();
    let mut saw_assistant = false;

    for line in transcript.lines() {
        let Some(evt) = parse_json_object_line(line) else {
            continue;
        };
        let ev_type = evt.get("type").and_then(Value::as_str);
        if ev_type == Some("assistant") {
            saw_assistant = true;
            if let Some(blocks) = evt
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
                        let id = b.get("id").and_then(Value::as_str).map(str::to_string);
                        let offset = inp
                            .get("offset")
                            .and_then(Value::as_u64)
                            .unwrap_or(1)
                            .max(1) as usize;
                        let limit = inp
                            .get("limit")
                            .and_then(Value::as_u64)
                            .map(|l| l as usize)
                            .unwrap_or(READ_DEFAULT_LINES);
                        let resolved = resolve_from(base_dir, fp).to_string_lossy().into_owned();
                        pending.push((id, resolved, offset, limit));
                    }
                }
            }
        } else if ev_type == Some("user")
            && let Some(blocks) = evt
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
        {
            for b in blocks {
                if b.get("type").and_then(Value::as_str) == Some("tool_result")
                    && let Some(tid) = b.get("tool_use_id").and_then(Value::as_str)
                {
                    let ok = b.get("is_error").and_then(Value::as_bool) != Some(true);
                    result_ok.insert(tid.to_string(), ok);
                }
            }
        }
    }

    if !saw_assistant {
        return None;
    }
    let has_any_results = !result_ok.is_empty();
    let mut spans = Vec::new();
    for (id, path, offset, limit) in pending {
        let accepted = match id.as_deref() {
            Some(tid) => result_ok.get(tid).copied().unwrap_or(false),
            None => !has_any_results,
        };
        if accepted && limit > 0 {
            spans.push(ReadSpan {
                path,
                start: offset,
                end: Some(offset.saturating_add(limit).saturating_sub(1)),
            });
        }
    }
    Some(spans)
}

/// Parse Codex stream-json transcript (`0.4.1:parseCodexReadCalls`).
/// Returns `None` if no `thread.started` or `turn.started` event was seen.
pub fn parse_codex_read_calls(transcript: &str, base_dir: &Path) -> Option<Vec<ReadSpan>> {
    let mut spans = Vec::new();
    let mut saw_start = false;
    for line in transcript.lines() {
        let Some(evt) = parse_json_object_line(line) else {
            continue;
        };
        let ev_type = evt.get("type").and_then(Value::as_str);
        if matches!(ev_type, Some("thread.started" | "turn.started")) {
            saw_start = true;
        }
        if ev_type == Some("item.completed")
            && let Some(item) = evt.get("item")
            && item.get("type").and_then(Value::as_str) == Some("command_execution")
            && item.get("exit_code").and_then(Value::as_i64) == Some(0)
            && let Some(cmd) = item.get("command").and_then(Value::as_str)
        {
            let agg = item.get("aggregated_output").and_then(Value::as_str);
            extract_codex_read_spans(cmd, agg, base_dir, &mut spans);
        }
    }
    saw_start.then_some(spans)
}

/// Runner-scoped transcript read parser (`0.4.1:parseReadCalls(text, runner, opts)`).
/// Returns `None` (fail closed → `unparseable`) for unsupported runners or unparseable transcripts.
pub fn parse_read_calls_for(
    transcript: &str,
    runner: &str,
    base_dir: &Path,
) -> Option<Vec<ReadSpan>> {
    match runner {
        "claude" => parse_claude_read_calls(transcript, base_dir),
        "codex" => parse_codex_read_calls(transcript, base_dir),
        "cursor" => parse_cursor_read_calls(transcript),
        "antigravity" => parse_antigravity_read_calls(transcript, base_dir),
        _ => None,
    }
}

/// Auto-detecting transcript read parser (kept for backward-compatible callers/tests).
pub fn parse_read_calls(transcript: &str, base_dir: &Path) -> Vec<ReadSpan> {
    let mut spans = Vec::new();
    if let Some(s) = parse_claude_read_calls(transcript, base_dir) {
        spans.extend(s);
    }
    if let Some(s) = parse_cursor_read_calls(transcript) {
        spans.extend(s);
    }
    if let Some(s) = parse_antigravity_read_calls(transcript, base_dir) {
        spans.extend(s);
    }
    for line in transcript.lines() {
        let Some(evt) = parse_json_object_line(line) else {
            continue;
        };
        if evt.get("type").and_then(Value::as_str) == Some("item.completed")
            && let Some(item) = evt.get("item")
            && item.get("type").and_then(Value::as_str) == Some("command_execution")
            && item.get("exit_code").and_then(Value::as_i64) == Some(0)
            && let Some(cmd) = item.get("command").and_then(Value::as_str)
        {
            let agg = item.get("aggregated_output").and_then(Value::as_str);
            extract_codex_read_spans(cmd, agg, base_dir, &mut spans);
        }
    }
    spans
}
