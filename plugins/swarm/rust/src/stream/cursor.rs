use serde_json::Value;
use std::collections::{HashMap, HashSet};

use crate::jsonl::{LineFramer, parse_json_object_line};
use crate::stream::{RunnerEvent, ShellRefusal, StreamError, StreamParser, StreamResult};
use crate::tokens::Tokens;

/// Port of `mapCursorUsage` (`src/cursor-stream.mjs:13-21`).
pub fn map_cursor_usage(usage: Option<&Value>) -> Option<Tokens> {
    let obj = usage?.as_object()?;
    let num = |k: &str| obj.get(k).and_then(Value::as_u64).unwrap_or(0);
    Some(Tokens {
        input: num("inputTokens"),
        output: num("outputTokens"),
        cache_read: num("cacheReadTokens"),
        cache_creation: num("cacheWriteTokens"),
    })
}

fn assistant_text(evt: &Value) -> String {
    let Some(content) = evt.get("message").and_then(|m| m.get("content")) else {
        return String::new();
    };
    if let Some(s) = content.as_str() {
        return s.to_string();
    }
    let Some(arr) = content.as_array() else {
        return String::new();
    };
    arr.iter()
        .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .collect()
}

fn shell_programs(shell: &Value) -> Vec<String> {
    let Some(cmds) = shell
        .get("args")
        .and_then(|a| a.get("simpleCommands"))
        .and_then(Value::as_array)
    else {
        return Vec::new();
    };
    cmds.iter()
        .filter_map(Value::as_str)
        .filter_map(|c| c.rsplit(['/', '\\']).next())
        .filter(|p| !p.is_empty() && *p != "cd")
        .map(str::to_string)
        .collect()
}

#[derive(Debug, Default)]
pub struct CursorStreamParser {
    framer: LineFramer,
    ended: bool,
    session_id: Option<String>,
    answer: String,
    ended_on_tool: bool,
    usage: Option<Tokens>,
    terminal: bool,
    result_seen: bool,
    error: Option<StreamError>,
    refused_order: Vec<String>,
    refused: HashMap<String, String>,
    accepted: HashSet<String>,
}

impl CursorStreamParser {
    fn fail(&mut self, code: &str, message: String, emit: &mut dyn FnMut(RunnerEvent)) {
        if self.terminal {
            return;
        }
        self.terminal = true;
        let err = StreamError {
            code: code.to_string(),
            message,
        };
        self.error = Some(err.clone());
        emit(RunnerEvent::Error {
            session_id: self.session_id.clone(),
            error: err,
        });
    }

    fn record_shell(&mut self, shell: &Value) {
        let programs = shell_programs(shell);
        if programs.is_empty() {
            return;
        }
        if let Some(rejected) = shell
            .get("result")
            .and_then(|r| r.get("rejected"))
            .filter(|v| !v.is_null() && **v != Value::Bool(false))
        {
            let cmd = rejected
                .get("command")
                .and_then(Value::as_str)
                .or_else(|| shell.get("args").and_then(|a| a.get("command")).and_then(Value::as_str))
                .unwrap_or("")
                .to_string();
            for p in programs {
                if !self.refused.contains_key(&p) {
                    self.refused_order.push(p.clone());
                    self.refused.insert(p, cmd.clone());
                }
            }
        } else {
            for p in programs {
                self.accepted.insert(p);
            }
        }
    }

    fn handle_line(&mut self, line: &str, emit: &mut dyn FnMut(RunnerEvent)) {
        let Some(evt) = parse_json_object_line(line) else {
            return;
        };
        if self.session_id.is_none()
            && let Some(sid) = evt
                .get("session_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        {
            self.session_id = Some(sid.to_string());
            emit(RunnerEvent::Session {
                session_id: sid.to_string(),
            });
        }
        match evt.get("type").and_then(Value::as_str).unwrap_or("") {
            "assistant" => {
                let text = assistant_text(&evt);
                if text.is_empty() {
                    return;
                }
                self.answer = text.clone();
                self.ended_on_tool = false;
                emit(RunnerEvent::Text {
                    session_id: self.session_id.clone(),
                    text,
                });
            }
            "tool_call" => {
                self.ended_on_tool = true;
                let sub = evt.get("subtype").and_then(Value::as_str).unwrap_or("");
                if sub == "started"
                    && let Some(call) = evt.get("tool_call").and_then(Value::as_object)
                    && let Some(name) = call.keys().find(|k| k.ends_with("ToolCall"))
                {
                    emit(RunnerEvent::Activity {
                        session_id: self.session_id.clone(),
                        label: name.trim_end_matches("ToolCall").to_string(),
                    });
                }
                if sub == "completed"
                    && let Some(shell) = evt.get("tool_call").and_then(|c| c.get("shellToolCall"))
                {
                    self.record_shell(shell);
                }
            }
            "thinking" => {
                emit(RunnerEvent::Activity {
                    session_id: self.session_id.clone(),
                    label: "thinking".to_string(),
                });
            }
            "result" => {
                self.result_seen = true;
                self.usage = map_cursor_usage(evt.get("usage"));
                if let Some(u) = self.usage {
                    emit(RunnerEvent::Usage {
                        session_id: self.session_id.clone(),
                        usage: u,
                    });
                }
                let sub = evt.get("subtype").and_then(Value::as_str);
                if evt.get("is_error").and_then(Value::as_bool) == Some(true)
                    || sub.is_some_and(|s| s != "success")
                {
                    let msg = evt
                        .get("result")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("Cursor result {}", sub.unwrap_or("is_error")));
                    self.fail("cursor_result_error", msg, emit);
                }
            }
            _ => {}
        }
    }
}

impl StreamParser for CursorStreamParser {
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
                "missing_terminal",
                "Cursor stream ended without a terminal result".to_string(),
                emit,
            );
            return;
        }
        if self.ended_on_tool || self.answer.is_empty() {
            self.fail(
                "no_final_message",
                "Cursor run ended on a tool call with no final assistant message".to_string(),
                emit,
            );
            return;
        }
        self.terminal = true;
        emit(RunnerEvent::Completed {
            session_id: self.session_id.clone(),
            real_model: None,
            usage: self.usage,
        });
    }

    fn result(&self) -> StreamResult {
        let shell_refused = self
            .refused_order
            .iter()
            .filter(|p| !self.accepted.contains(*p))
            .filter_map(|p| {
                self.refused.get(p).map(|cmd| ShellRefusal {
                    program: p.clone(),
                    command: cmd.clone(),
                })
            })
            .collect();
        StreamResult {
            session_id: self.session_id.clone(),
            real_model: None,
            output: if self.error.is_some() {
                String::new()
            } else {
                self.answer.clone()
            },
            usage: self.usage.unwrap_or_default(),
            counted: self.usage.is_some(),
            terminal: self.terminal,
            stop_reason: None,
            cost_usd: None,
            num_turns: None,
            api_key_source: None,
            error: self.error.clone(),
            shell_refused,
        }
    }
}
