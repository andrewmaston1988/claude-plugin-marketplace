pub mod agent_nudge;
pub mod agy;
pub mod ctx;
pub mod cursor;
pub mod dispatch_gate;
pub mod foreground_guard;
pub mod grade_nudge;
pub mod input;
pub mod leaf_guard;
pub mod leaf_write_guard;
pub mod native;
pub mod nudge;
pub mod output;
pub mod output_guard;
pub mod prune_nudge;
pub mod skill_ack;
pub mod workflow_nudge;

use serde_json::{Value, json};
use std::env;
use std::ffi::OsString;
use std::io::{self, Read, Write};
use std::path::Path;

use crate::NODE_REQUIRED;
use crate::command::bang_alias;
use ctx::Ctx;

const ALIAS_DENIAL: &str = "swarm leaf guard: a git `!` alias leaks GIT_DIR/GIT_WORK_TREE into everything it runs -- run the command directly instead of through an alias";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Host {
    Claude,
    Antigravity,
    Cursor,
}

pub enum Posture {
    Allow,
    Deny,
}

pub struct Hook {
    pub event: String,
    pub host: Host,
    pub posture: Posture,
}

impl Hook {
    /// Dispatch a native hook before Node resolution when `target` is in `native::TABLE`.
    pub fn try_native(&self, ctx: &Ctx, target: &Path, args: &[OsString]) -> Option<io::Result<i32>> {
        let file_name = target.file_name()?.to_str()?;
        let effective_name = if self.host == Host::Cursor && file_name == "leaf-guard.mjs" {
            "cursor-hook.mjs"
        } else {
            file_name
        };
        let entry = native::lookup(effective_name)?;
        let outcome = native::invoke_guarded(entry, ctx, args, None);
        Some(outcome.write_and_code())
    }

    pub fn missing_node(&self) -> io::Result<i32> {
        let denial = match self.posture {
            Posture::Allow => {
                eprintln!("{NODE_REQUIRED}");
                None
            }
            Posture::Deny if self.host == Host::Cursor => self.leaf_denial(),
            Posture::Deny if env::var_os("SWARM_LEAF").is_some_and(|value| value == "1") => {
                self.leaf_denial()
            }
            Posture::Deny => None,
        };

        let (response, code) = match (self.host, self.event.as_str(), denial) {
            (Host::Cursor, _, Some(reason)) => (
                json!({
                    "permission": "deny",
                    "user_message": reason,
                    "agent_message": reason
                }),
                2,
            ),
            (Host::Cursor, _, None) => (json!({ "permission": "allow" }), 0),
            (Host::Claude, _, Some(reason)) => (
                json!({
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason
                    }
                }),
                0,
            ),
            (Host::Claude, _, None) => return Ok(0),
            (Host::Antigravity, "PreToolUse", Some(reason)) => {
                (json!({"decision": "deny", "reason": reason}), 0)
            }
            (Host::Antigravity, "PreToolUse" | "Stop", _) => (json!({"decision": "allow"}), 0),
            (Host::Antigravity, _, _) => (json!({}), 0),
        };
        io::stdout()
            .lock()
            .write_all(response.to_string().as_bytes())?;
        Ok(code)
    }

    fn leaf_denial(&self) -> Option<String> {
        let mut input = Vec::new();
        let read = io::stdin().lock().read_to_end(&mut input);
        let field = match self.host {
            Host::Claude => "/tool_input/command",
            Host::Antigravity => "/toolCall/args/CommandLine",
            Host::Cursor => "/command",
        };
        let payload = read
            .ok()
            .and_then(|_| serde_json::from_slice::<Value>(&input).ok())
            .unwrap_or(Value::Null);
        if payload
            .pointer(field)
            .and_then(Value::as_str)
            .is_some_and(bang_alias)
        {
            return Some(ALIAS_DENIAL.into());
        }
        env::var_os("SWARM_LEAF_GUARD")
            .filter(|guard| !guard.is_empty())
            .map(|guard| {
                format!(
                    "leaf guard \"{}\" could not run: {NODE_REQUIRED}",
                    guard.to_string_lossy()
                )
            })
    }
}
