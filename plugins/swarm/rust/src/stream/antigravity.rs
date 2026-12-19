use serde_json::Value;

use crate::jsonl::{LineFramer, parse_json_object_line};
use crate::stream::{RunnerEvent, StreamError, StreamParser, StreamResult, describe_tool_arg};
use crate::tokens::Tokens;

const TOOL_ARG_KEYS: &[&str] = &[
    "Path",
    "path",
    "CommandLine",
    "command",
    "Query",
    "query",
    "SearchPath",
];

/// Port of `mapAntigravityUsage` (`src/antigravity-stream.mjs:9-17`).
pub fn map_antigravity_usage(usage: Option<&Value>) -> Option<Tokens> {
    let obj = usage?.as_object()?;
    let num = |k: &str| obj.get(k).and_then(Value::as_u64).unwrap_or(0);
    Some(Tokens {
        input: num("input_tokens"),
        output: num("output_tokens"),
        cache_read: num("cache_read_tokens"),
        cache_creation: 0,
    })
}

/// Port of `classifyAntigravityStreamError` (`src/antigravity-stream.mjs:34-44`).
pub fn classify_antigravity_stream_error(raw: &str) -> StreamError {
    let text = raw.trim();
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("invalid model selection")
        && text
            .as_bytes()
            .get("invalid model selection".len())
            .is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_')
    {
        let stripped = lower
            .find("\navailable models:")
            .or_else(|| lower.find("\r\navailable models:"))
            .map(|i| &text[..i])
            .unwrap_or(text);
        let first = stripped.lines().next().unwrap_or(text).trim();
        return StreamError {
            code: "unknown-model".to_string(),
            message: first.to_string(),
        };
    }
    if lower.contains("not authenticated")
        || lower.contains("authentication required")
        || lower.contains("not logged in")
        || lower.contains("unauthenticated")
    {
        return StreamError {
            code: "login".to_string(),
            message: "Antigravity is not logged in — run `agy` to authenticate".to_string(),
        };
    }
    StreamError {
        code: "antigravity_result_error".to_string(),
        message: if text.is_empty() {
            "Antigravity result reported ERROR".to_string()
        } else {
            text.to_string()
        },
    }
}

#[derive(Debug, Default)]
pub struct AntigravityStreamParser {
    framer: LineFramer,
    resumed: bool,
    ended: bool,
    session_id: Option<String>,
    answer: String,
    step_usage: Option<Tokens>,
    result_usage: Option<Tokens>,
    result_seen: bool,
    terminal: bool,
    error: Option<StreamError>,
}

impl AntigravityStreamParser {
    pub fn new(resumed: bool) -> Self {
        Self {
            resumed,
            ..Self::default()
        }
    }

    fn set_session(&mut self, id: Option<&str>, emit: &mut dyn FnMut(RunnerEvent)) {
        if self.session_id.is_some() {
            return;
        }
        if let Some(s) = id.filter(|s| !s.is_empty()) {
            self.session_id = Some(s.to_string());
            emit(RunnerEvent::Session {
                session_id: s.to_string(),
            });
        }
    }

    fn fail(&mut self, err: StreamError, emit: &mut dyn FnMut(RunnerEvent)) {
        if self.terminal {
            return;
        }
        self.terminal = true;
        self.error = Some(err.clone());
        emit(RunnerEvent::Error {
            session_id: self.session_id.clone(),
            error: err,
        });
    }

    fn handle_step(&mut self, su: &Value, emit: &mut dyn FnMut(RunnerEvent)) {
        self.set_session(su.get("conversation_id").and_then(Value::as_str), emit);
        let st = su.get("step_type").and_then(Value::as_str).unwrap_or("");
        let state = su.get("state").and_then(Value::as_str).unwrap_or("");
        if st == "tool"
            && state == "ACTIVE"
            && let Some(name) = su.get("tool_name").and_then(Value::as_str).filter(|s| !s.is_empty())
        {
            let params = su.get("tool_info").and_then(|ti| ti.get("parameters"));
            emit(RunnerEvent::Activity {
                session_id: self.session_id.clone(),
                label: describe_tool_arg(name, params, TOOL_ARG_KEYS),
            });
            return;
        }
        if st == "agent_response" {
            let delta = su.get("text_delta").and_then(Value::as_str).unwrap_or("");
            emit(RunnerEvent::Activity {
                session_id: self.session_id.clone(),
                label: if delta.is_empty() {
                    "thinking".to_string()
                } else {
                    "responding".to_string()
                },
            });
            if !delta.is_empty() {
                emit(RunnerEvent::Text {
                    session_id: self.session_id.clone(),
                    text: delta.to_string(),
                });
            }
            if state == "DONE"
                && let Some(mapped) = map_antigravity_usage(su.get("usage"))
            {
                let next = self.step_usage.map_or(mapped, |prev| prev.add(mapped));
                self.step_usage = Some(next);
                emit(RunnerEvent::Usage {
                    session_id: self.session_id.clone(),
                    usage: next,
                });
            }
        }
    }

    fn handle_result(&mut self, res: &Value, emit: &mut dyn FnMut(RunnerEvent)) {
        self.result_seen = true;
        self.set_session(res.get("conversation_id").and_then(Value::as_str), emit);
        if res.get("status").and_then(Value::as_str) == Some("ERROR")
            || res.get("error").is_some_and(|v| !v.is_null())
        {
            let raw = res
                .get("error")
                .or_else(|| res.get("finished_reason"))
                .and_then(Value::as_str)
                .unwrap_or("");
            self.fail(classify_antigravity_stream_error(raw), emit);
            return;
        }
        if let Some(so) = res.get("structured_output").filter(|v| !v.is_null()) {
            self.answer = crate::json::to_string_js(so);
        } else {
            self.answer = res
                .get("response")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
        }
        if self.step_usage.is_none()
            && !self.resumed
            && let Some(u) = map_antigravity_usage(res.get("usage"))
        {
            self.result_usage = Some(u);
            emit(RunnerEvent::Usage {
                session_id: self.session_id.clone(),
                usage: u,
            });
        }
    }

    fn handle_line(&mut self, line: &str, emit: &mut dyn FnMut(RunnerEvent)) {
        let Some(evt) = parse_json_object_line(line) else {
            return;
        };
        self.set_session(evt.get("conversation_id").and_then(Value::as_str), emit);
        match evt.get("event").and_then(Value::as_str).unwrap_or("") {
            "step_update" => {
                if let Some(su) = evt.get("step_update") {
                    self.handle_step(su, emit);
                }
            }
            "result" => {
                if let Some(res) = evt.get("result") {
                    self.handle_result(res, emit);
                }
            }
            _ => {}
        }
    }

    fn picked_usage(&self) -> Option<Tokens> {
        self.step_usage.or(self.result_usage)
    }
}

impl StreamParser for AntigravityStreamParser {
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
        if self.terminal {
            return;
        }
        if !self.result_seen {
            self.fail(
                StreamError {
                    code: "missing_terminal".to_string(),
                    message: "Antigravity stream ended without a terminal result".to_string(),
                },
                emit,
            );
            return;
        }
        if self.answer.trim().is_empty() {
            self.fail(
                StreamError {
                    code: "no_final_message".to_string(),
                    message: "Antigravity run ended without a final assistant response".to_string(),
                },
                emit,
            );
            return;
        }
        self.terminal = true;
        emit(RunnerEvent::Completed {
            session_id: self.session_id.clone(),
            real_model: None,
            usage: self.picked_usage(),
        });
    }

    fn result(&self) -> StreamResult {
        let usage = self.picked_usage();
        let output = match &self.error {
            Some(e) if e.code == "unknown-model" => e.message.clone(),
            Some(_) => String::new(),
            None => self.answer.clone(),
        };
        StreamResult {
            session_id: self.session_id.clone(),
            real_model: None,
            output,
            usage: usage.unwrap_or_default(),
            counted: usage.is_some(),
            terminal: self.terminal,
            stop_reason: None,
            cost_usd: None,
            num_turns: None,
            api_key_source: None,
            error: self.error.clone(),
            shell_refused: Vec::new(),
        }
    }
}
