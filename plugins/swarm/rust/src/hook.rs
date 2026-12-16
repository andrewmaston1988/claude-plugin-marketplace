use serde_json::{Value, json};
use std::env;
use std::io::{self, Read, Write};

use crate::NODE_REQUIRED;

const ALIAS_DENIAL: &str = "swarm leaf guard: a git `!` alias leaks GIT_DIR/GIT_WORK_TREE into everything it runs -- run the command directly instead of through an alias";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Host {
    Claude,
    Antigravity,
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
    pub fn missing_node(&self) -> io::Result<()> {
        let denial = match self.posture {
            Posture::Allow => {
                eprintln!("{NODE_REQUIRED}");
                None
            }
            Posture::Deny if env::var_os("SWARM_LEAF").is_some_and(|value| value == "1") => {
                self.leaf_denial()
            }
            Posture::Deny => None,
        };

        let response = match (self.host, self.event.as_str(), denial) {
            (Host::Claude, _, Some(reason)) => json!({
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason
                }
            }),
            (Host::Claude, _, None) => return Ok(()),
            (Host::Antigravity, "PreToolUse", Some(reason)) => {
                json!({"decision": "deny", "reason": reason})
            }
            (Host::Antigravity, "PreToolUse" | "Stop", _) => json!({"decision": "allow"}),
            (Host::Antigravity, _, _) => json!({}),
        };
        io::stdout()
            .lock()
            .write_all(response.to_string().as_bytes())
    }

    fn leaf_denial(&self) -> Option<String> {
        let mut input = Vec::new();
        let read = io::stdin().lock().read_to_end(&mut input);
        let field = match self.host {
            Host::Claude => "/tool_input/command",
            Host::Antigravity => "/toolCall/args/CommandLine",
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

fn word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn word_at(text: &str, index: usize) -> bool {
    text.as_bytes().get(index).copied().is_some_and(word)
}

fn whole_words<'a>(text: &'a str, token: &'a str) -> impl Iterator<Item = &'a str> {
    text.match_indices(token).filter_map(move |(index, _)| {
        let end = index + token.len();
        if (index > 0 && word_at(text, index - 1)) || word_at(text, end) {
            return None;
        }
        Some(&text[end..])
    })
}

fn js_space(ch: char) -> bool {
    matches!(ch, '\u{0009}'..='\u{000D}' | ' ' | '\u{00A0}' | '\u{1680}'
        | '\u{2000}'..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}'
        | '\u{205F}' | '\u{3000}' | '\u{FEFF}')
}

fn after_space(text: &str) -> Option<&str> {
    let trimmed = text.trim_start_matches(js_space);
    (trimmed.len() < text.len()).then_some(trimmed)
}

fn after_alias_name(text: &str) -> Option<&str> {
    let tail = text
        .trim_start_matches(|ch: char| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'));
    (tail.len() < text.len()).then_some(tail)
}

fn unquote(text: &str) -> &str {
    text.strip_prefix(['\'', '"']).unwrap_or(text)
}

fn bang_alias(command: &str) -> bool {
    command.split([';', '&', '|']).any(|segment| {
        for git in whole_words(segment, "git") {
            let line = git.split('\n').next().unwrap_or("");
            let inline = line.match_indices("-c").any(|(index, _)| {
                after_space(&git[index + 2..])
                    .and_then(|text| unquote(text).strip_prefix("alias."))
                    .and_then(after_alias_name)
                    .and_then(|text| text.strip_prefix('='))
                    .is_some_and(|text| unquote(text).starts_with('!'))
            });
            let configured = whole_words(line, "config").any(|tail| {
                let config = &git[line.len() - tail.len()..];
                tail.match_indices("alias.").any(|(index, _)| {
                    (index == 0 || !word_at(config, index - 1))
                        && after_alias_name(&config[index + "alias.".len()..])
                            .and_then(after_space)
                            .is_some_and(|text| unquote(text).starts_with('!'))
                })
            });
            if inline || configured {
                return true;
            }
        }
        false
    })
}
