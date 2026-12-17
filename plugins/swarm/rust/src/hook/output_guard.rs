use serde_json::Value;

use crate::command::{blank_quoted, has_process_sub, is_piped, swarm_subcommand_re};
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};

const DENY_REASON: &str = "swarm run/perf output is the seating record — run it bare and read all of it; to keep it, redirect to a file (> out.txt) and Read the file whole";

pub fn decide(ctx: &Ctx, payload: Option<&Value>) -> Option<Value> {
    if ctx.env_var("SWARM_LEAF") == Some("1") {
        return None;
    }
    let p = payload?;
    let tool = p.get("tool_name").and_then(Value::as_str)?;
    if tool != "Bash" && tool != "PowerShell" {
        return None;
    }
    let cmd = p
        .get("tool_input")?
        .get("command")?
        .as_str()
        .filter(|s| !s.is_empty())?;
    let blanked = blank_quoted(cmd);
    for sub in ["run", "perf"] {
        let re = swarm_subcommand_re(sub, true);
        for m in re.find_iter(&blanked) {
            let from = m.end();
            if is_piped(&blanked, from) || has_process_sub(&blanked, from) {
                return Some(claude_deny(DENY_REASON));
            }
        }
    }
    None
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    if ctx.env_var("SWARM_LEAF") == Some("1") {
        return Outcome::silent();
    }
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let payload = input::parse_json(&raw);
    match decide(ctx, payload.as_ref()) {
        Some(val) => Outcome::json_bare(&val, 0),
        None => Outcome::silent(),
    }
}
