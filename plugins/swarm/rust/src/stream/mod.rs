pub mod antigravity;
pub mod claude;
pub mod codex;
pub mod cursor;

use serde_json::Value;

use crate::tokens::Tokens;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamError {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellRefusal {
    pub program: String,
    pub command: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum RunnerEvent {
    Session {
        session_id: String,
    },
    Text {
        session_id: Option<String>,
        text: String,
    },
    Usage {
        session_id: Option<String>,
        usage: Tokens,
    },
    Activity {
        session_id: Option<String>,
        label: String,
    },
    Completed {
        session_id: Option<String>,
        real_model: Option<String>,
        usage: Option<Tokens>,
    },
    Error {
        session_id: Option<String>,
        error: StreamError,
    },
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct StreamResult {
    pub session_id: Option<String>,
    pub real_model: Option<String>,
    pub output: String,
    pub usage: Tokens,
    pub counted: bool,
    pub terminal: bool,
    pub stop_reason: Option<String>,
    pub cost_usd: Option<f64>,
    pub num_turns: Option<u64>,
    pub api_key_source: Option<String>,
    pub error: Option<StreamError>,
    pub shell_refused: Vec<ShellRefusal>,
}

pub trait StreamParser: Send {
    fn feed(&mut self, chunk: &str, emit: &mut dyn FnMut(RunnerEvent));
    fn end(&mut self, emit: &mut dyn FnMut(RunnerEvent));
    fn result(&self) -> StreamResult;
}

pub fn create_runner_parser(runner: &str, resumed: bool) -> Result<Box<dyn StreamParser>, String> {
    match runner.trim().to_ascii_lowercase().as_str() {
        "claude" => Ok(Box::new(claude::ClaudeStreamParser::default())),
        "codex" => Ok(Box::new(codex::CodexStreamParser::default())),
        "cursor" => Ok(Box::new(cursor::CursorStreamParser::default())),
        "antigravity" => Ok(Box::new(antigravity::AntigravityStreamParser::new(resumed))),
        other => Err(format!("No stream parser registered for runner '{other}'")),
    }
}

/// Shared tool-activity formatter: picks the first non-empty string field in `keys`,
/// truncating to 40 chars with `…`.
pub(crate) fn describe_tool_arg(name: &str, input: Option<&Value>, keys: &[&str]) -> String {
    if let Some(obj) = input.and_then(Value::as_object) {
        for &k in keys {
            if let Some(v) = obj.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let mut chars = v.chars();
                let arg: String = if v.chars().count() > 40 {
                    let prefix: String = chars.by_ref().take(39).collect();
                    format!("{prefix}…")
                } else {
                    v.to_string()
                };
                return format!("{name} {arg}");
            }
        }
    }
    name.to_string()
}
