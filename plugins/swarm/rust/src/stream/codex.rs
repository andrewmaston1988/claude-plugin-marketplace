use serde_json::Value;

use crate::jsonl::{LineFramer, parse_json_object_line};
use crate::stream::{RunnerEvent, StreamError, StreamParser, StreamResult};
use crate::tokens::Tokens;

fn num_u64(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> u64 {
    for &k in keys {
        if let Some(n) = obj.get(k).and_then(Value::as_u64) {
            return n;
        }
    }
    0
}

/// Port of `codexUsage` (`src/stream.mjs:74-85`): OpenAI counts cached input INSIDE `input_tokens`.
pub fn codex_usage(usage: &Value) -> Tokens {
    let Some(obj) = usage.as_object() else {
        return Tokens::default();
    };
    let cache_read = num_u64(
        obj,
        &["cached_input_tokens", "cache_read_input_tokens", "cacheRead"],
    );
    let raw_input = num_u64(obj, &["input_tokens", "inputTokens", "input"]);
    Tokens {
        input: raw_input.saturating_sub(cache_read),
        output: num_u64(obj, &["output_tokens", "outputTokens", "output"]),
        cache_creation: num_u64(obj, &["cache_creation_input_tokens", "cacheCreation"]),
        cache_read,
    }
}

fn text_from_value(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            for k in ["text", "delta", "content", "output_text", "outputText"] {
                if let Some(Value::String(s)) = map.get(k) {
                    return s.clone();
                }
            }
            for k in ["content", "parts"] {
                if let Some(Value::Array(arr)) = map.get(k) {
                    return arr.iter().map(text_from_value).collect();
                }
            }
            String::new()
        }
        _ => String::new(),
    }
}

fn item_text(item: &Value) -> String {
    for k in ["text", "content", "message", "output_text"] {
        if let Some(v) = item.get(k) {
            let t = text_from_value(v);
            if !t.is_empty() {
                return t;
            }
        }
    }
    String::new()
}

fn session_from(event: &Value) -> Option<String> {
    for k in ["thread_id", "threadId", "session_id", "sessionId"] {
        if let Some(s) = event.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            return Some(s.to_string());
        }
    }
    for k in ["thread", "session"] {
        if let Some(s) = event
            .get(k)
            .and_then(|o| o.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_string());
        }
    }
    None
}

fn model_from(event: &Value) -> Option<String> {
    for k in ["model", "real_model", "realModel"] {
        if let Some(s) = event.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            return Some(s.to_string());
        }
    }
    event
        .get("turn")
        .and_then(|t| t.get("model"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn error_from(event: &Value, fallback_code: &str) -> StreamError {
    let val = event
        .get("error")
        .or_else(|| event.get("reason"))
        .or_else(|| event.get("message"))
        .unwrap_or(event);
    if let Some(s) = val.as_str() {
        return StreamError {
            code: fallback_code.to_string(),
            message: s.to_string(),
        };
    }
    if let Some(obj) = val.as_object() {
        let code = obj
            .get("code")
            .and_then(Value::as_str)
            .unwrap_or(fallback_code)
            .to_string();
        let message = obj
            .get("message")
            .and_then(Value::as_str)
            .or_else(|| obj.get("code").and_then(Value::as_str))
            .unwrap_or("Codex runner failed")
            .to_string();
        return StreamError { code, message };
    }
    StreamError {
        code: fallback_code.to_string(),
        message: "Codex runner failed".to_string(),
    }
}

fn activity_label(item: &Value) -> Option<String> {
    let kind = item
        .get("type")
        .or_else(|| item.get("kind"))
        .or_else(|| item.get("item_type"))
        .and_then(Value::as_str)?;
    let lower = kind.to_ascii_lowercase();
    if lower.contains("message") || lower.contains("text") {
        return None;
    }
    let detail = item
        .get("command")
        .or_else(|| item.get("name"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    Some(match detail {
        Some(d) => format!("{kind} {d}"),
        None => kind.to_string(),
    })
}

fn is_message_item(item: &Value) -> bool {
    let kind = item
        .get("type")
        .or_else(|| item.get("kind"))
        .or_else(|| item.get("item_type"))
        .and_then(Value::as_str);
    kind.is_none_or(|k| k.to_ascii_lowercase().contains("message"))
}

#[derive(Debug, Default)]
pub struct CodexStreamParser {
    framer: LineFramer,
    ended: bool,
    terminal: bool,
    session_id: Option<String>,
    real_model: Option<String>,
    usage: Tokens,
    error: Option<StreamError>,
    pending_error: Option<StreamError>,
    turns: u64,
    in_turn: bool,
    output_entries: Vec<(String, String)>,
}

impl CodexStreamParser {
    fn begin_turn(&mut self) {
        if !self.in_turn {
            self.in_turn = true;
            self.turns += 1;
        }
    }

    fn final_message(&self) -> String {
        self.output_entries
            .last()
            .map(|(_, v)| v.clone())
            .unwrap_or_default()
    }

    fn upsert_output(&mut self, key: String, text: String, delta: bool) -> String {
        if text.is_empty() {
            return String::new();
        }
        if let Some((_, prev)) = self.output_entries.iter_mut().find(|(k, _)| k == &key) {
            if delta {
                prev.push_str(&text);
                return text;
            }
            let emitted = text
                .strip_prefix(prev.as_str())
                .unwrap_or(&text)
                .to_string();
            *prev = text;
            emitted
        } else {
            let emitted = text.clone();
            self.output_entries.push((key, text));
            emitted
        }
    }

    fn record_usage(&mut self, val: &Value, emit: &mut dyn FnMut(RunnerEvent)) {
        let next = codex_usage(val);
        if next.total() == 0 {
            return;
        }
        self.begin_turn();
        self.usage = next;
        emit(RunnerEvent::Usage {
            session_id: self.session_id.clone(),
            usage: next,
        });
    }

    fn finish(
        &mut self,
        output: Option<String>,
        err: Option<StreamError>,
        emit: &mut dyn FnMut(RunnerEvent),
    ) {
        if self.terminal {
            return;
        }
        if let Some(text) = output.filter(|s| !s.is_empty())
            && self.final_message().is_empty()
        {
            self.output_entries.push(("__final__".to_string(), text));
        }
        self.terminal = true;
        if let Some(e) = err {
            self.error = Some(e.clone());
            emit(RunnerEvent::Error {
                session_id: self.session_id.clone(),
                error: e,
            });
        } else {
            emit(RunnerEvent::Completed {
                session_id: self.session_id.clone(),
                real_model: self.real_model.clone(),
                usage: (self.usage.total() > 0).then_some(self.usage),
            });
        }
    }

    fn handle_line(&mut self, line: &str, emit: &mut dyn FnMut(RunnerEvent)) {
        let Some(event) = parse_json_object_line(line) else {
            return;
        };
        if self.session_id.is_none()
            && let Some(sid) = session_from(&event)
        {
            self.session_id = Some(sid.clone());
            emit(RunnerEvent::Session { session_id: sid });
        }
        if let Some(m) = model_from(&event) {
            self.real_model = Some(m);
        }
        let ty = event
            .get("type")
            .or_else(|| event.get("event"))
            .and_then(Value::as_str)
            .unwrap_or("");
        match ty {
            "thread.started" | "thread.created" => {}
            "response.output_text.delta" | "output_text.delta" | "text.delta" => {
                let text = event
                    .get("delta")
                    .or_else(|| event.get("text"))
                    .or_else(|| event.get("output_text"))
                    .map(text_from_value)
                    .unwrap_or_default();
                let key = event
                    .get("item_id")
                    .or_else(|| event.get("itemId"))
                    .or_else(|| event.get("id"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("item-{}", self.output_entries.len()));
                let emitted = self.upsert_output(key, text, true);
                if !emitted.is_empty() {
                    self.begin_turn();
                    emit(RunnerEvent::Text {
                        session_id: self.session_id.clone(),
                        text: emitted,
                    });
                }
            }
            "item.started" | "item.updated" | "item.completed" => {
                let item = event
                    .get("item")
                    .or_else(|| event.get("data"))
                    .unwrap_or(&event);
                if let Some(label) = activity_label(item) {
                    self.begin_turn();
                    emit(RunnerEvent::Activity {
                        session_id: self.session_id.clone(),
                        label,
                    });
                }
                if is_message_item(item) {
                    let text = item_text(item);
                    if !text.is_empty() {
                        let key = item
                            .get("id")
                            .or_else(|| event.get("item_id"))
                            .or_else(|| event.get("itemId"))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("item-{}", self.output_entries.len()));
                        let emitted = self.upsert_output(key, text, false);
                        if !emitted.is_empty() {
                            self.begin_turn();
                            emit(RunnerEvent::Text {
                                session_id: self.session_id.clone(),
                                text: emitted,
                            });
                        }
                    }
                }
                if let Some(u) = item.get("usage").or_else(|| event.get("usage")) {
                    self.record_usage(u, emit);
                }
            }
            "turn.started" | "turn.updated" => {
                if let Some(u) = event
                    .get("usage")
                    .or_else(|| event.get("turn").and_then(|t| t.get("usage")))
                {
                    self.record_usage(u, emit);
                }
            }
            "turn.completed" | "response.completed" => {
                if let Some(u) = event
                    .get("usage")
                    .or_else(|| event.get("turn").and_then(|t| t.get("usage")))
                    .or_else(|| event.get("response").and_then(|r| r.get("usage")))
                {
                    self.record_usage(u, emit);
                }
                self.begin_turn();
                let out = event
                    .get("output_text")
                    .or_else(|| event.get("output"))
                    .map(text_from_value);
                self.finish(out, None, emit);
            }
            "error" => {
                self.pending_error = Some(error_from(&event, "reconnect"));
            }
            "turn.failed" | "response.failed" => {
                let err = error_from(&event, "runner_error");
                self.finish(None, Some(err), emit);
            }
            _ if event.get("error").is_some_and(|v| !v.is_null()) => {
                let err = error_from(&event, "runner_error");
                self.finish(None, Some(err), emit);
            }
            _ => {}
        }
    }
}

impl StreamParser for CodexStreamParser {
    fn feed(&mut self, chunk: &str, emit: &mut dyn FnMut(RunnerEvent)) {
        if self.ended {
            return;
        }
        let mut lines = Vec::new();
        self.framer.push(chunk, |l| lines.push(l.to_string()));
        for l in lines {
            self.handle_line(&l, emit);
        }
    }

    fn end(&mut self, emit: &mut dyn FnMut(RunnerEvent)) {
        if self.ended {
            return;
        }
        let mut tail = None;
        self.framer.finish(|l| tail = Some(l.to_string()));
        if let Some(l) = tail {
            self.handle_line(&l, emit);
        }
        self.ended = true;
        if !self.terminal {
            let err = self.pending_error.clone().unwrap_or_else(|| StreamError {
                code: "missing_terminal".to_string(),
                message: "Codex stream ended without a terminal event".to_string(),
            });
            self.finish(None, Some(err), emit);
        }
    }

    fn result(&self) -> StreamResult {
        StreamResult {
            session_id: self.session_id.clone(),
            real_model: self.real_model.clone(),
            output: self.final_message(),
            usage: self.usage,
            counted: self.usage.total() > 0,
            terminal: self.terminal,
            stop_reason: None,
            cost_usd: None,
            num_turns: Some(self.turns),
            api_key_source: None,
            error: self.error.clone(),
            shell_refused: Vec::new(),
        }
    }
}
