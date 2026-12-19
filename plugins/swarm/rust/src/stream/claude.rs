use serde_json::Value;

use crate::jsonl::{LineFramer, parse_json_object_line};
use crate::stream::{RunnerEvent, StreamError, StreamParser, StreamResult, describe_tool_arg};
use crate::tokens::{Tokens, UsageAccumulator, pick_final_tokens};

const ARG_KEYS: &[&str] = &["file_path", "path", "url", "command", "pattern", "query"];

pub fn describe_tool_use(block: &Value) -> String {
    let name = block.get("name").and_then(Value::as_str).unwrap_or("");
    describe_tool_arg(name, block.get("input"), ARG_KEYS)
}

#[derive(Debug, Default)]
pub struct ClaudeStreamParser {
    framer: LineFramer,
    ended: bool,
    terminal: bool,
    session_id: Option<String>,
    real_model: Option<String>,
    usage: Tokens,
    acc: UsageAccumulator,
    output: String,
    stop_reason: Option<String>,
    cost_usd: Option<f64>,
    num_turns: Option<u64>,
    api_key_source: Option<String>,
    error: Option<StreamError>,
}

impl ClaudeStreamParser {
    fn handle_line(&mut self, line: &str, emit: &mut dyn FnMut(RunnerEvent)) {
        let Some(evt) = parse_json_object_line(line) else {
            return;
        };
        let ty = evt.get("type").and_then(Value::as_str).unwrap_or("");
        match ty {
            "system" if evt.get("subtype").and_then(Value::as_str) == Some("init") => {
                if let Some(sid) = evt
                    .get("session_id")
                    .or_else(|| evt.get("sessionId"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    self.session_id = Some(sid.to_string());
                    emit(RunnerEvent::Session {
                        session_id: sid.to_string(),
                    });
                }
                if let Some(m) = evt.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    self.real_model = Some(m.to_string());
                }
                if let Some(k) = evt.get("apiKeySource").and_then(Value::as_str) {
                    self.api_key_source = Some(k.to_string());
                }
            }
            "assistant" => {
                if let Some(msg) = evt.get("message") {
                    if let Some(u) = msg.get("usage") {
                        let id = msg.get("id").and_then(Value::as_str).unwrap_or("?");
                        self.acc.record(id, u);
                        self.usage = self.acc.totals();
                        emit(RunnerEvent::Usage {
                            session_id: self.session_id.clone(),
                            usage: self.usage,
                        });
                    }
                    if let Some(sr) = msg
                        .get("stop_reason")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        self.stop_reason = Some(sr.to_string());
                    }
                    if let Some(blocks) = msg.get("content").and_then(Value::as_array) {
                        for block in blocks {
                            if block.get("type").and_then(Value::as_str) == Some("tool_use")
                                && block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .is_some_and(|s| !s.is_empty())
                            {
                                emit(RunnerEvent::Activity {
                                    session_id: self.session_id.clone(),
                                    label: describe_tool_use(block),
                                });
                            }
                        }
                    }
                }
            }
            "result" => {
                if let Some(so) = evt.get("structured_output").filter(|v| !v.is_null()) {
                    self.output = crate::json::to_string_js(so);
                } else if let Some(s) = evt.get("result").and_then(Value::as_str) {
                    self.output = s.to_string();
                }
                if let Some(nt) = evt.get("num_turns").and_then(Value::as_u64) {
                    self.num_turns = Some(nt);
                }
                let is_err = evt.get("is_error").and_then(Value::as_bool) == Some(true)
                    || evt.get("subtype").and_then(Value::as_str) == Some("error");
                if is_err {
                    let subtype = evt.get("subtype").and_then(Value::as_str).unwrap_or("");
                    let schema_give_up = subtype.starts_with("error_max_structured_output");
                    let err = StreamError {
                        code: if schema_give_up {
                            "schema_error".to_string()
                        } else {
                            evt.get("error")
                                .and_then(|e| e.get("code"))
                                .or_else(|| evt.get("error_code"))
                                .and_then(Value::as_str)
                                .unwrap_or("runner_error")
                                .to_string()
                        },
                        message: if schema_give_up {
                            format!("Claude runner ended with {subtype}")
                        } else {
                            evt.get("result")
                                .and_then(Value::as_str)
                                .unwrap_or("Claude runner failed")
                                .to_string()
                        },
                    };
                    self.error = Some(err.clone());
                    self.terminal = true;
                    emit(RunnerEvent::Error {
                        session_id: self.session_id.clone(),
                        error: err,
                    });
                    return;
                }
                self.usage = pick_final_tokens(evt.get("usage"), self.usage);
                if let Some(c) = evt.get("total_cost_usd").and_then(Value::as_f64) {
                    self.cost_usd = Some(c);
                }
                if let Some(k) = evt.get("apiKeySource").and_then(Value::as_str) {
                    self.api_key_source = Some(k.to_string());
                }
                self.terminal = true;
                emit(RunnerEvent::Completed {
                    session_id: self.session_id.clone(),
                    real_model: self.real_model.clone(),
                    usage: Some(self.usage),
                });
            }
            _ => {}
        }
    }
}

impl StreamParser for ClaudeStreamParser {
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
            self.terminal = true;
            let err = StreamError {
                code: "missing_terminal".to_string(),
                message: "Claude stream ended without a terminal result".to_string(),
            };
            self.error = Some(err.clone());
            emit(RunnerEvent::Error {
                session_id: self.session_id.clone(),
                error: err,
            });
        }
    }

    fn result(&self) -> StreamResult {
        StreamResult {
            session_id: self.session_id.clone(),
            real_model: self.real_model.clone(),
            output: self.output.clone(),
            usage: self.usage,
            counted: self.usage.total() > 0,
            terminal: self.terminal,
            stop_reason: self.stop_reason.clone(),
            cost_usd: self.cost_usd,
            num_turns: self.num_turns,
            api_key_source: self.api_key_source.clone(),
            error: self.error.clone(),
            shell_refused: Vec::new(),
        }
    }
}
