use regex::Regex;
use serde_json::Value;
use std::sync::OnceLock;

use crate::fsx;
use crate::hook::ctx::Ctx;
use crate::hook::dispatch_gate::{grouping_marker_path, marker_path, shape_marker_path};
use crate::hook::input::{self, SWARM_SKILLS, SWARM_SKILLS_PATTERN};
use crate::hook::output::Outcome;
use crate::markers::{now_ms, with_session_write};

fn acked_skill(payload: &Value) -> Option<String> {
    static CODEX_READ_RE: OnceLock<Regex> = OnceLock::new();
    let tool = payload.get("tool_name").and_then(Value::as_str)?;
    if tool == "Skill" {
        let raw = payload
            .get("tool_input")
            .and_then(|ti| ti.get("skill"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let skill = raw.strip_prefix("swarm:").unwrap_or(raw);
        return SWARM_SKILLS.contains(&skill).then(|| skill.to_string());
    }
    if tool == "Bash" && input::is_codex_payload(payload) {
        let cmd = payload
            .get("tool_input")
            .and_then(|ti| ti.get("command"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let re = CODEX_READ_RE.get_or_init(|| {
            Regex::new(&format!(
                r"(?i)(?:^|[;&|])\s*(?:get-content|gc|cat|head|type|sed|less|more)(?-u:\b).*skills[\\/]+({SWARM_SKILLS_PATTERN})[\\/]+SKILL\.md"
            ))
            .unwrap()
        });
        return re.captures(cmd).map(|c| c[1].to_ascii_lowercase());
    }
    None
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let Some(payload) = input::read_json_payload(stdin_opt) else {
        return Outcome::silent();
    };
    let Some(skill) = acked_skill(&payload) else {
        return Outcome::silent();
    };
    let session_id = input::session_id(&payload);
    if session_id.is_empty() {
        return Outcome::silent();
    }
    let home = ctx.state_dir();
    let target = match skill.as_str() {
        "swarm" => marker_path(home, &session_id),
        "orchestrating-agents" => grouping_marker_path(home, &session_id),
        _ => shape_marker_path(home, &session_id),
    };
    let stamp = now_ms().to_string();
    let _ = with_session_write(home, &session_id, || fsx::write_text(&target, &stamp));
    Outcome::silent()
}
