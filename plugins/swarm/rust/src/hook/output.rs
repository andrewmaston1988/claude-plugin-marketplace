use serde_json::{Value, json};
use std::io::{self, Write};

pub struct Outcome {
    pub stdout: Option<String>,
    pub exit: i32,
    pub after_write: Option<Box<dyn FnOnce()>>,
}

impl Outcome {
    pub fn silent() -> Self {
        Self {
            stdout: None,
            exit: 0,
            after_write: None,
        }
    }

    pub fn json_bare(value: &Value, exit: i32) -> Self {
        Self {
            stdout: Some(value.to_string()),
            exit,
            after_write: None,
        }
    }

    pub fn json_line(value: &Value, exit: i32) -> Self {
        Self {
            stdout: Some(format!("{}\n", value)),
            exit,
            after_write: None,
        }
    }

    pub fn with_after_write(mut self, f: impl FnOnce() + 'static) -> Self {
        self.after_write = Some(Box::new(f));
        self
    }

    pub fn write_and_code(self) -> io::Result<i32> {
        if let Some(text) = self.stdout {
            let mut out = io::stdout().lock();
            out.write_all(text.as_bytes())?;
            out.flush()?;
        }
        if let Some(after) = self.after_write {
            after();
        }
        Ok(self.exit)
    }
}

pub fn claude_deny(reason: &str) -> Value {
    json!({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason
        }
    })
}

#[allow(dead_code)]
pub fn claude_context(event: &str, text: &str) -> Value {
    json!({
        "hookSpecificOutput": {
            "hookEventName": event,
            "additionalContext": text
        }
    })
}

pub fn cursor_allow() -> Outcome {
    Outcome::json_bare(&json!({ "permission": "allow" }), 0)
}

pub fn cursor_deny(reason: &str) -> Outcome {
    Outcome::json_bare(
        &json!({
            "permission": "deny",
            "user_message": reason,
            "agent_message": reason
        }),
        2,
    )
}
