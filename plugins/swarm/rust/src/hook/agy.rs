use serde_json::{Value, json};
use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::native;
use crate::hook::output::Outcome;
use crate::node;
use crate::paths;

pub fn translate_output(event: &str, raw_stdout: &str) -> Value {
    let trimmed = raw_stdout.trim();
    let parsed = if trimmed.is_empty() {
        None
    } else {
        serde_json::from_str::<Value>(trimmed).ok()
    };

    if event == "PreToolUse" {
        if let Some(hso) = parsed
            .as_ref()
            .and_then(|v| v.get("hookSpecificOutput"))
            .and_then(Value::as_object)
        {
            if hso.get("permissionDecision").and_then(Value::as_str) == Some("deny") {
                let reason = hso
                    .get("permissionDecisionReason")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Denied by swarm hook");
                return json!({
                    "decision": "deny",
                    "reason": reason
                });
            }
        }
        return json!({ "decision": "allow" });
    }

    if event == "SessionStart" {
        if let Some(ctx_text) = parsed
            .as_ref()
            .and_then(|v| v.get("hookSpecificOutput"))
            .and_then(|h| h.get("additionalContext"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return json!({
                "injectSteps": [{ "systemMessage": { "systemMessage": ctx_text } }]
            });
        }
        return json!({});
    }

    if event == "Stop" {
        if parsed
            .as_ref()
            .and_then(|v| v.get("decision"))
            .and_then(Value::as_str)
            == Some("block")
        {
            let reason = parsed
                .as_ref()
                .and_then(|v| v.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("");
            return json!({
                "decision": "continue",
                "reason": reason
            });
        }
        return json!({ "decision": "allow" });
    }

    json!({})
}

pub fn run_with_stdin(ctx: &Ctx, args: &[OsString], stdin_opt: Option<&str>) -> Outcome {
    let Some(target_rel) = args.first().and_then(|a| a.to_str()) else {
        return Outcome::json_line(&json!({}), 0);
    };
    let agy = input::read_json_payload(stdin_opt).unwrap_or_else(|| json!({}));
    let event = agy
        .get("hookEventName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let default_cwd = ctx.cwd().to_string_lossy().into_owned();
    let translated = input::translate_antigravity(&agy, &default_cwd);
    let translated_json = translated.to_string();

    let inner_ctx = if event == "Stop" {
        ctx.with_env("CLAUDE_CODE_ENTRYPOINT", "sdk-agy")
    } else {
        ctx.clone()
    };

    let target_name = Path::new(target_rel)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");

    let (child_stdout, after_write) = if let Some(entry) = native::lookup(target_name) {
        let out = native::invoke_guarded(entry, &inner_ctx, &args[1..], Some(&translated_json));
        (out.stdout.unwrap_or_default(), out.after_write)
    } else {
        (
            forward_inner_node(&inner_ctx, target_rel, &translated_json).unwrap_or_default(),
            None,
        )
    };

    let out = translate_output(event, &child_stdout);
    let mut outcome = Outcome::json_line(&out, 0);
    outcome.after_write = after_write;
    outcome
}

fn forward_inner_node(ctx: &Ctx, target_rel: &str, stdin_json: &str) -> Option<String> {
    let state_env = paths::state_env(&ctx.state_dir);
    let node_bin = node::resolve(&ctx.plugin_root, &ctx.state_dir, &state_env)?;
    let target_abs = ctx.plugin_root.join(target_rel);
    let mut cmd = Command::new(node_bin);
    cmd.arg(target_abs)
        .current_dir(&ctx.plugin_root)
        .env("SWARM_HOME", state_env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(ep) = ctx.env_var("CLAUDE_CODE_ENTRYPOINT") {
        cmd.env("CLAUDE_CODE_ENTRYPOINT", ep);
    }
    let mut child = cmd.spawn().ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(stdin_json.as_bytes());
    }
    let output = child.wait_with_output().ok()?;
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub fn crash_outcome() -> Outcome {
    Outcome::json_line(&json!({}), 0)
}
