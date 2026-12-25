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

/// The longest end of a path that is kept.
const PATH_TAIL: usize = 28;

/// Long absolute paths cut to their last folders, `…/serve/model.rs`: a leaf's tree is deep, and
/// the cut below would leave only the part every line has in common.
fn short_paths(text: &str) -> String {
    text.split_inclusive(|c: char| c.is_whitespace() || "'\"`();|&=,".contains(c))
        .map(|piece| {
            let slashed = piece.replace('\\', "/");
            let absolute = slashed.starts_with('/') || slashed.get(1..3) == Some(":/");
            if !absolute || piece.chars().count() <= PATH_TAIL {
                return piece.to_string();
            }
            let mut parts = slashed.rsplit('/');
            let mut tail = parts.next().unwrap_or_default().to_string();
            for part in parts {
                if tail.chars().count() + part.chars().count() >= PATH_TAIL {
                    break;
                }
                tail = format!("{part}/{tail}");
            }
            format!("…/{tail}")
        })
        .collect()
}

/// Shared tool-activity formatter: picks the first non-empty string field in `keys`,
/// shortening its paths, then truncating to 40 chars with `…`.
pub(crate) fn describe_tool_arg(name: &str, input: Option<&Value>, keys: &[&str]) -> String {
    if let Some(obj) = input.and_then(Value::as_object) {
        for &k in keys {
            if let Some(v) = obj.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let mut arg = short_paths(v);
                if arg.chars().count() > 40 {
                    arg = arg.chars().take(39).collect::<String>() + "…";
                }
                return format!("{name} {arg}");
            }
        }
    }
    name.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn line(name: &str, arg: &str) -> String {
        describe_tool_arg(name, Some(&json!({ "arg": arg })), &["arg"])
    }

    #[test]
    fn a_long_path_keeps_its_end() {
        let tree = "/home/ubuntu/.swarm/worktrees/f9b7916a0c4d4a5f9b7916a0c4d4a5/find-1";
        assert_eq!(line("Read", &format!("{tree}/src/serve/model.rs")), "Read …/find-1/src/serve/model.rs");
        assert_eq!(line("Edit", r"C:\Users\Andrew\.swarm\.worktrees\run\find-1\src\main.rs"), "Edit …/run/find-1/src/main.rs");
        assert_eq!(line("Bash", &format!("cd {tree} && cargo test")), "Bash cd …/find-1 && cargo test");
        assert_eq!(line("Bash", &format!("grep -n 'x' \"{tree}/a.rs\"")), "Bash grep -n 'x' \"…/find-1/a.rs\"");
    }

    #[test]
    fn other_text_is_only_cut_at_forty_characters() {
        assert_eq!(line("Read", "/etc/hosts"), "Read /etc/hosts");
        assert_eq!(line("Grep", "handler"), "Grep handler");
        let url = "https://example.com/a/long/address/that/goes/on";
        assert_eq!(line("WebFetch", url), format!("WebFetch {}…", &url[..39]));
        assert_eq!(line("Read", &format!("/tmp/a/b/{}", "n".repeat(60))), format!("Read …/{}…", "n".repeat(37)));
    }
}
