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
pub mod port_nudge;
pub mod prune_nudge;
pub mod skill_ack;
pub mod ultraswarm;
pub mod workflow_nudge;

use serde_json::{Value, json};
use std::env;
use std::ffi::OsString;
use std::io::{self, Read};
use std::path::Path;

use crate::BINARY_REQUIRED;
use crate::command::bang_alias;
use ctx::Ctx;
use leaf_guard::ALIAS_DENIAL;
use output::{claude_deny, cursor_allow, cursor_deny};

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

    pub fn missing_runtime(&self) -> io::Result<i32> {
        let denial = match self.posture {
            Posture::Allow => {
                eprintln!("{BINARY_REQUIRED}");
                None
            }
            Posture::Deny if self.host == Host::Cursor => self.leaf_denial(),
            Posture::Deny if env::var_os("SWARM_LEAF").is_some_and(|value| value == "1") => {
                self.leaf_denial()
            }
            Posture::Deny => None,
        };

        let outcome = match (self.host, self.event.as_str(), denial) {
            (Host::Cursor, _, Some(reason)) => cursor_deny(&reason),
            (Host::Cursor, _, None) => cursor_allow(),
            (Host::Claude, _, Some(reason)) => output::Outcome::json_bare(&claude_deny(&reason), 0),
            (Host::Claude, _, None) => return Ok(0),
            (Host::Antigravity, "PreToolUse", Some(reason)) => {
                output::Outcome::json_bare(&json!({"decision": "deny", "reason": reason}), 0)
            }
            (Host::Antigravity, "PreToolUse" | "Stop", _) => {
                output::Outcome::json_bare(&json!({"decision": "allow"}), 0)
            }
            (Host::Antigravity, _, _) => output::Outcome::json_bare(&json!({}), 0),
        };
        outcome.write_and_code()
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
                    "leaf guard \"{}\" could not run: {BINARY_REQUIRED}",
                    guard.to_string_lossy()
                )
            })
    }
}
