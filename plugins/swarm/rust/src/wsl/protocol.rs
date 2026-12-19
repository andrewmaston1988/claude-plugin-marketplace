use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const PROTOCOL: &str = "v1";
pub const MAX_BODY_BYTES: usize = 128 * 1024 * 1024;
pub const MAX_CGI_HEADER_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecRequest {
    pub cmd: String,
    #[serde(default)]
    pub argv: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default, rename = "pluginRoot")]
    pub plugin_root: Option<String>,
    #[serde(default, rename = "requesterHome")]
    pub requester_home: Option<String>,
    #[serde(default)]
    pub repos: Vec<Value>,
    #[serde(default, rename = "landedBases")]
    pub landed_bases: Vec<String>,
    #[serde(default)]
    pub env: serde_json::Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ExecFrame {
    Line { s: String, line: String },
    Git { git: Value },
    Exit { exit: i32 },
}

impl ExecFrame {
    pub fn out(line: impl Into<String>) -> Self {
        Self::Line {
            s: "out".to_string(),
            line: line.into(),
        }
    }

    pub fn err(line: impl Into<String>) -> Self {
        Self::Line {
            s: "err".to_string(),
            line: line.into(),
        }
    }

    pub fn exit(code: i32) -> Self {
        Self::Exit { exit: code }
    }

    pub fn to_ndjson_line(&self) -> String {
        let mut s = serde_json::to_string(self).unwrap_or_else(|_| "{}".to_string());
        s.push('\n');
        s
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub ok: bool,
    pub protocol: String,
    pub version: String,
    pub host: String,
    pub live: usize,
    #[serde(rename = "activeRuns")]
    pub active_runs: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorBody {
    pub error: String,
}

/// Constant-time bearer header comparison (`Bearer <token>`).
pub fn bearer_matches(header: Option<&str>, token: &str) -> bool {
    let Some(h) = header else {
        return false;
    };
    let Some(given) = h.strip_prefix("Bearer ") else {
        return false;
    };
    let a = given.as_bytes();
    let b = token.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Only loopback `localhost:<port>` or `127.0.0.1:<port>` is accepted for `Host`.
pub fn host_allowed(host: Option<&str>, port: u16) -> bool {
    let Some(h) = host else {
        return false;
    };
    let lower = h.trim().to_ascii_lowercase();
    lower == format!("localhost:{port}") || lower == format!("127.0.0.1:{port}")
}

/// Parse `/v1/<rest>` and return `Ok(rest)` or `Err(refusal_message)` for 426.
pub fn strip_protocol_prefix(path: &str) -> Result<&str, String> {
    let prefix = format!("/{PROTOCOL}");
    if path == prefix {
        return Ok("/");
    }
    if let Some(rest) = path.strip_prefix(&format!("{prefix}/")) {
        return Ok(rest);
    }
    Err(format!(
        "unsupported protocol prefix — this service speaks /{PROTOCOL}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bearer_and_host_checks() {
        assert!(bearer_matches(Some("Bearer secret123"), "secret123"));
        assert!(!bearer_matches(Some("Bearer secret124"), "secret123"));
        assert!(!bearer_matches(Some("Basic secret123"), "secret123"));
        assert!(!bearer_matches(None, "secret123"));
        assert!(host_allowed(Some("127.0.0.1:47123"), 47123));
        assert!(host_allowed(Some("LOCALHOST:47123"), 47123));
        assert!(!host_allowed(Some("evil.example:47123"), 47123));
        assert!(!host_allowed(Some("127.0.0.1:9999"), 47123));
        assert_eq!(strip_protocol_prefix("/v1/health").unwrap(), "health");
        assert!(strip_protocol_prefix("/v2/health").is_err());
    }
}
