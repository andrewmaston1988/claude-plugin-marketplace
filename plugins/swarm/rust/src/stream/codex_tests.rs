use super::*;
use crate::stream::StreamParser;
use serde_json::json;

fn feed_lines(lines: &[serde_json::Value]) -> StreamResult {
    let mut p = CodexStreamParser::default();
    let mut emit = |_| {};
    for v in lines {
        let s = format!("{v}\n");
        p.feed(&s, &mut emit);
    }
    p.end(&mut emit);
    p.result()
}

#[test]
fn accumulates_output_text_deltas_and_cached_usage() {
    let res = feed_lines(&[
        json!({"type": "thread.started", "thread_id": "thr-1"}),
        json!({"type": "response.output_text.delta", "delta": "hello "}),
        json!({"type": "response.output_text.delta", "delta": "world"}),
        json!({"type": "turn.completed", "usage": {"input_tokens": 100, "cached_input_tokens": 20, "output_tokens": 10}}),
    ]);
    assert_eq!(res.session_id.as_deref(), Some("thr-1"));
    assert_eq!(res.output, "hello world");
    assert_eq!(res.usage.input, 80);
    assert_eq!(res.usage.cache_read, 20);
    assert_eq!(res.usage.output, 10);
}

#[test]
fn captures_final_only_turn_completed_output_text() {
    let res = feed_lines(&[
        json!({"type": "turn.completed", "output_text": "final answer"}),
    ]);
    assert_eq!(res.output, "final answer");
}

#[test]
fn ignores_reasoning_and_command_execution_items_in_final_output() {
    let res = feed_lines(&[
        json!({"type": "item.completed", "item": {"type": "reasoning", "text": "internal thought"}}),
        json!({"type": "item.completed", "item": {"type": "command_execution", "command": "ls", "aggregated_output": "a\n"}}),
        json!({"type": "item.completed", "item": {"type": "agent_message", "text": "visible answer"}}),
        json!({"type": "turn.completed"}),
    ]);
    assert_eq!(res.output, "visible answer");
}
