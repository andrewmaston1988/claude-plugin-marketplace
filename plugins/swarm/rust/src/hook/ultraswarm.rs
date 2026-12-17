use serde_json::{Value, json};
use std::collections::HashSet;

use crate::fsx;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::Outcome;
use crate::markers::{now_ms, sweep_on_start};
use crate::providers::{allowed_roots_for, enabled_provider_ids, provider_config};
use crate::roots::is_under_root;
use crate::usage::normalize::UsageSnapshot;
use crate::usage::read_cached_usage;
use crate::usage::render::notable_lines;

pub const MODE_ARMED: &str = "[swarm leaves launchable here]";
pub const MODE_UNARMED: &str = "[cwd outside every allowedRoots — no swarm leaves]";

const IDENTITY: &str =
    "You have swarm. The operator has decided in advance: swarm is PRE-AUTHORISED.";
const SETUP_IDENTITY: &str = "You have the swarm plugin but it is not configured, the operator has installed it and expects it to work. The first thing that you must do is run /swarm:swarm setup";

pub const KEYWORD_LINE: &str = "`ultraswarm` in this prompt is the operator asking for this work to be swarmed — the block below is what that means.";

fn agent_row(enabled: &[String]) -> String {
    let tier = if enabled.is_empty() {
        "setup pending".to_string()
    } else {
        enabled.join(", ")
    };
    let where_str = if enabled.iter().any(|p| p == "claude") {
        "must be on Claude"
    } else {
        "must stay on this host"
    };
    format!(
        r#"| "An Agent/Workflow will do" | Swarm is the fan-out tier ({tier}); Agent only for one run that {where_str}. |"#
    )
}

fn block_lines(mode: &str, identity: &str, enabled: &[String]) -> String {
    [
        "<EXTREMELY_IMPORTANT>".to_string(),
        identity.to_string(),
        "It spreads cost across providers, optimises spend, offloads and compresses carried"
            .to_string(),
        "context, and applies committee judgement. The trade-off is settled — not yours to weigh."
            .to_string(),
        String::new(),
        "<EXTREMELY-IMPORTANT>".to_string(),
        "If there is even a 1% chance work can be delegated, fanned out, or judged by".to_string(),
        "another model, you ABSOLUTELY MUST swarm it.".to_string(),
        "This is not negotiable. You cannot rationalise your way out of it.".to_string(),
        "</EXTREMELY-IMPORTANT>".to_string(),
        String::new(),
        "## The Rule".to_string(),
        "**Before any delegable work**: invoke Skill(swarm:swarm), read orchestrating-agents"
            .to_string(),
        "and executing-swarms, print the derivation (partition §2, block §2a, graph §3), then models ->"
            .to_string(),
        "author -> run -> --confirm. Ask none of the settled calls: presenting one back for"
            .to_string(),
        "approval is the defect.".to_string(),
        "Solo ONLY for a conversational reply, a single one-read question, or a trivial edit."
            .to_string(),
        String::new(),
        "## Red Flags".to_string(),
        "| Thought | Reality |".to_string(),
        "|---|---|".to_string(),
        r#"| "Inline is quicker" | The operator decided in advance. Period. |"#.to_string(),
        r#"| "It's too small to swarm" | Size is not the test. The decision is already made. |"#
            .to_string(),
        r#"| "A leaf will do it worse" | You verify every leaf; committee judgement beats one pass. |"#
            .to_string(),
        r#"| "I'll check with the operator first" | They answered in advance. Asking back is the defect. |"#
            .to_string(),
        r#"| "I know the command, I can skip the skill" | The command arrives without the rules that govern it. |"#
            .to_string(),
        agent_row(enabled),
        r#"| "I'll peek at the leaf's log" | One status check, then hands-off until the notification. |"#
            .to_string(),
        String::new(),
        format!("Mode: {mode}"),
        "</EXTREMELY_IMPORTANT>".to_string(),
    ]
    .join("\n")
}

pub fn standing_block(mode: &str, enabled: &[String]) -> String {
    block_lines(mode, IDENTITY, enabled)
}

pub fn setup_block(mode: &str) -> String {
    block_lines(mode, SETUP_IDENTITY, &[])
}

fn all_provider_ids(config: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(p) = config.and_then(|c| c.get("providers")).and_then(Value::as_object) {
        for k in p.keys() {
            if seen.insert(k.clone()) {
                out.push(k.clone());
            }
        }
    }
    for id in ["ollama", "codex", "claude"] {
        if seen.insert(id.to_string()) {
            out.push(id.to_string());
        }
    }
    out
}

pub fn configured_roots(config: Option<&Value>) -> Vec<String> {
    let empty = Value::Object(Default::default());
    let cfg = config.unwrap_or(&empty);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for id in all_provider_ids(config) {
        if provider_config(cfg, &id)
            .get("enabled")
            .and_then(Value::as_bool)
            == Some(false)
        {
            continue;
        }
        if let Some(roots) = allowed_roots_for(cfg, &id).roots {
            for r in roots {
                if seen.insert(r.clone()) {
                    out.push(r);
                }
            }
        }
    }
    if let Some(arr) = cfg
        .get("provider")
        .and_then(|p| p.get("allowedRoots"))
        .and_then(Value::as_array)
    {
        for r in arr.iter().filter_map(Value::as_str) {
            if seen.insert(r.to_string()) {
                out.push(r.to_string());
            }
        }
    }
    out
}

pub fn mode_for(cwd: &str, config: Option<&Value>) -> &'static str {
    let roots = configured_roots(config);
    if roots.is_empty() || cwd.is_empty() {
        return MODE_UNARMED;
    }
    if roots.iter().any(|r| is_under_root(cwd, r)) {
        MODE_ARMED
    } else {
        MODE_UNARMED
    }
}

fn is_keyword_neighbor(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'-')
}

/// Hand-rolled port of `/(^|[^\w./-])ultraswarm(?![\w./-])/i`.
pub fn has_keyword(prompt: &str) -> bool {
    let bytes = prompt.as_bytes();
    let needle = b"ultraswarm";
    if bytes.len() < needle.len() {
        return false;
    }
    for i in 0..=bytes.len() - needle.len() {
        if bytes[i..i + needle.len()].eq_ignore_ascii_case(needle) {
            let prev_ok = i == 0 || !is_keyword_neighbor(bytes[i - 1]);
            let next_ok =
                i + needle.len() == bytes.len() || !is_keyword_neighbor(bytes[i + needle.len()]);
            if prev_ok && next_ok {
                return true;
            }
        }
    }
    false
}

pub fn decide(
    event: &str,
    prompt: &str,
    cwd: &str,
    config: Option<&Value>,
    enabled: &[String],
    usage: &[UsageSnapshot],
    now: i64,
) -> Option<String> {
    let unconfigured = event == "SessionStart" && configured_roots(config).is_empty();
    let armed = match event {
        "SessionStart" => {
            config
                .and_then(|c| c.get("swarm"))
                .and_then(|s| s.get("always"))
                .and_then(Value::as_bool)
                == Some(true)
                || unconfigured
        }
        "UserPromptSubmit" => has_keyword(prompt),
        _ => false,
    };
    if !armed {
        return None;
    }
    let mode = mode_for(cwd, config);
    let head = if event == "UserPromptSubmit" {
        format!("{KEYWORD_LINE}\n")
    } else {
        String::new()
    };
    let body = if unconfigured {
        setup_block(mode)
    } else {
        standing_block(mode, enabled)
    };
    let block = format!("{head}{body}");
    let lines = notable_lines(usage, now);
    if lines.is_empty() {
        Some(block)
    } else {
        Some(format!("{block}\n{}", lines.join("\n")))
    }
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let Some(payload) = input::read_json_payload(stdin_opt) else {
        return Outcome::silent();
    };
    let event = input::str_field(&payload, "hook_event_name").unwrap_or("");
    let now = now_ms();
    if event == "SessionStart" {
        let correlated = ctx
            .env_var("CORRELATION_ID")
            .is_some_and(|s| !s.is_empty());
        sweep_on_start(ctx.state_dir(), correlated, now);
    }
    if ctx
        .env_var("CORRELATION_ID")
        .is_some_and(|s| !s.is_empty())
    {
        return Outcome::silent();
    }
    let config = fsx::read_json(&ctx.config_path());
    let empty = Value::Object(Default::default());
    let cfg_ref = config.as_ref().unwrap_or(&empty);
    let enabled = enabled_provider_ids(cfg_ref);
    let usage = read_cached_usage(cfg_ref, ctx.state_dir(), Some(now));
    let prompt = input::str_field(&payload, "prompt").unwrap_or("");
    let default_cwd = ctx.cwd().to_string_lossy().into_owned();
    let cwd = input::str_field(&payload, "cwd")
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_cwd);
    let Some(text) = decide(event, prompt, cwd, config.as_ref(), &enabled, &usage, now) else {
        return Outcome::silent();
    };
    Outcome::json_line(
        &json!({
            "hookSpecificOutput": {
                "hookEventName": event,
                "additionalContext": text
            }
        }),
        0,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyword_boundary_checks() {
        assert!(has_keyword("please ULTRASWARM this"));
        assert!(has_keyword("ultraswarm!"));
        assert!(has_keyword("—ultraswarm—"));
        assert!(!has_keyword("edit hooks/ultraswarm.mjs"));
        assert!(!has_keyword("tests/ultraswarm.test.mjs failed"));
        assert!(!has_keyword("see ultraswarm-notes"));
        assert!(!has_keyword("my_ultraswarm"));
    }

    #[test]
    fn standing_block_and_agent_row_verbatim() {
        let enabled = vec!["claude".to_string(), "ollama".to_string()];
        let b = standing_block(MODE_ARMED, &enabled);
        assert!(b.starts_with("<EXTREMELY_IMPORTANT>\nYou have swarm. The operator has decided in advance: swarm is PRE-AUTHORISED."));
        assert!(b.contains("Swarm is the fan-out tier (claude, ollama); Agent only for one run that must be on Claude."));
        assert!(b.ends_with(&format!("Mode: {MODE_ARMED}\n</EXTREMELY_IMPORTANT>")));

        let no_claude = vec!["ollama".to_string()];
        let b2 = standing_block(MODE_UNARMED, &no_claude);
        assert!(b2.contains("Swarm is the fan-out tier (ollama); Agent only for one run that must stay on this host."));
    }
}
