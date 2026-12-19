use swarm::stream::{RunnerEvent, create_runner_parser};

#[test]
fn claude_stream_json_and_structured_output_and_missing_terminal() {
    let mut p = create_runner_parser("claude", false).unwrap();
    let mut events = Vec::new();
    let transcript = concat!(
        "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"s-1\",\"model\":\"claude-sonnet-4-6\",\"apiKeySource\":\"oauth\"}\n",
        "{\"type\":\"assistant\",\"message\":{\"id\":\"m1\",\"stop_reason\":\"tool_use\",\"usage\":{\"input_tokens\":100,\"output_tokens\":20,\"cache_read_input_tokens\":500},\"content\":[{\"type\":\"tool_use\",\"name\":\"Read\",\"input\":{\"file_path\":\"src/lib.rs\"}}]}}\n",
        "{\"type\":\"assistant\",\"message\":{\"id\":\"m1\",\"stop_reason\":\"end_turn\",\"usage\":{\"input_tokens\":100,\"output_tokens\":45,\"cache_read_input_tokens\":500},\"content\":[]}}\n",
        "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"raw\",\"structured_output\":{\"ok\":true},\"num_turns\":2,\"total_cost_usd\":0.12}\n"
    );
    p.feed(transcript, &mut |e| events.push(e));
    p.end(&mut |e| events.push(e));
    let r = p.result();
    assert!(r.terminal);
    assert!(r.error.is_none());
    assert_eq!(r.session_id.as_deref(), Some("s-1"));
    assert_eq!(r.real_model.as_deref(), Some("claude-sonnet-4-6"));
    assert_eq!(r.output, "{\"ok\":true}");
    assert_eq!(r.usage.input, 100);
    assert_eq!(r.usage.output, 45);
    assert_eq!(r.usage.cache_read, 500);
    assert_eq!(r.stop_reason.as_deref(), Some("end_turn"));
    assert_eq!(r.num_turns, Some(2));
    assert!(events.iter().any(|e| matches!(e, RunnerEvent::Activity { label, .. } if label == "Read src/lib.rs")));

    // Legacy plain text without JSONL -> missing_terminal error on parser (run_task applies Claude legacy escape hatch)
    let mut plain = create_runner_parser("claude", false).unwrap();
    plain.feed("plain text answer\n", &mut |_| {});
    plain.end(&mut |_| {});
    let pr = plain.result();
    assert_eq!(pr.error.as_ref().map(|e| e.code.as_str()), Some("missing_terminal"));
}

#[test]
fn codex_stream_handles_cached_input_reconnect_recovery_and_missing_terminal() {
    let mut p = create_runner_parser("codex", false).unwrap();
    let transcript = concat!(
        "{\"type\":\"thread.started\",\"thread_id\":\"th-9\"}\n",
        "{\"type\":\"error\",\"message\":\"transient reconnect\"}\n",
        "{\"type\":\"item.completed\",\"item\":{\"id\":\"i1\",\"type\":\"agent_message\",\"text\":\"interim\"}}\n",
        "{\"type\":\"item.completed\",\"item\":{\"id\":\"i2\",\"type\":\"agent_message\",\"text\":\"final answer\"}}\n",
        "{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":1000,\"cached_input_tokens\":600,\"output_tokens\":80}}\n"
    );
    p.feed(transcript, &mut |_| {});
    p.end(&mut |_| {});
    let r = p.result();
    assert!(r.terminal);
    assert!(r.error.is_none());
    assert_eq!(r.session_id.as_deref(), Some("th-9"));
    assert_eq!(r.output, "final answer");
    assert_eq!(r.usage.input, 400);
    assert_eq!(r.usage.cache_read, 600);
    assert_eq!(r.usage.output, 80);
    assert_eq!(r.num_turns, Some(1));

    // Missing terminal fails closed with reconnect error if held
    let mut broken = create_runner_parser("codex", false).unwrap();
    broken.feed("{\"type\":\"error\",\"message\":\"network dropped\"}\n", &mut |_| {});
    broken.end(&mut |_| {});
    let br = broken.result();
    assert_eq!(br.error.as_ref().map(|e| e.code.as_str()), Some("reconnect"));
    assert_eq!(br.num_turns, Some(0));
}

#[test]
fn cursor_stream_captures_last_assistant_and_shell_refusals() {
    let mut p = create_runner_parser("cursor", false).unwrap();
    let transcript = concat!(
        "{\"type\":\"assistant\",\"session_id\":\"cur-1\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"first\"}]}}\n",
        "{\"type\":\"tool_call\",\"subtype\":\"completed\",\"tool_call\":{\"shellToolCall\":{\"args\":{\"command\":\"rm -rf x\",\"simpleCommands\":[\"cd\",\"/usr/bin/rm\"]},\"result\":{\"rejected\":{\"command\":\"rm -rf x\"}}}}}\n",
        "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"done\"}]}}\n",
        "{\"type\":\"result\",\"subtype\":\"success\",\"usage\":{\"inputTokens\":50,\"outputTokens\":10,\"cacheReadTokens\":200,\"cacheWriteTokens\":5}}\n"
    );
    p.feed(transcript, &mut |_| {});
    p.end(&mut |_| {});
    let r = p.result();
    assert!(r.error.is_none());
    assert_eq!(r.output, "done");
    assert!(r.counted);
    assert_eq!(r.usage.input, 50);
    assert_eq!(r.usage.cache_creation, 5);
    assert_eq!(r.shell_refused.len(), 1);
    assert_eq!(r.shell_refused[0].program, "rm");
}

#[test]
fn antigravity_stream_handles_resumed_step_usage_and_unknown_model() {
    let mut p = create_runner_parser("antigravity", true).unwrap();
    let transcript = concat!(
        "{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"c-7\",\"step_type\":\"agent_response\",\"state\":\"DONE\",\"text_delta\":\"hi\",\"usage\":{\"input_tokens\":30,\"output_tokens\":10,\"cache_read_tokens\":100}}}\n",
        "{\"event\":\"result\",\"result\":{\"conversation_id\":\"c-7\",\"status\":\"OK\",\"response\":\"final agy\",\"usage\":{\"input_tokens\":999,\"output_tokens\":999,\"cache_read_tokens\":999}}}\n"
    );
    p.feed(transcript, &mut |_| {});
    p.end(&mut |_| {});
    let r = p.result();
    assert!(r.error.is_none());
    assert_eq!(r.session_id.as_deref(), Some("c-7"));
    assert_eq!(r.output, "final agy");
    assert_eq!(r.usage.input, 30);
    assert_eq!(r.usage.output, 10);

    let mut bad = create_runner_parser("antigravity", false).unwrap();
    bad.feed(
        "{\"event\":\"result\",\"result\":{\"status\":\"ERROR\",\"error\":\"Invalid model selection: nope\\nAvailable models: a, b\"}}\n",
        &mut |_| {},
    );
    bad.end(&mut |_| {});
    let br = bad.result();
    assert_eq!(br.error.as_ref().map(|e| e.code.as_str()), Some("unknown-model"));
    assert_eq!(br.output, "Invalid model selection: nope");
}
