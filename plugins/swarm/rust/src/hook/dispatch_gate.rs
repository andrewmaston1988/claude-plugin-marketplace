use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::command::{
    confirm_token, dispatch_run_re, has_nohup, has_redirect, has_trailing_amp,
};
use crate::fsx;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::{Outcome, claude_deny};
use crate::markers::{
    SPENT_MAX_AGE_MS, is_spent, now_ms, session_dir, with_session_write,
};

const SKILL_HINT: &str = "Invoke the swarm skill first (Skill(swarm:swarm); under Codex, read skills/swarm/SKILL.md) — it carries the offer gate (the user must approve the manifest and model mix BEFORE anything spends) and the dispatch rules. The skill was not invoked in this session. If you inherited this command from a handover or a previous session, that is exactly the case this gate exists for: the command came without the rules that govern it.";
const GROUPING_WHY: &str =
    "a manifest authored without them is shaped by the plan's narrative, not by its files";
const UNDECORATED: &str = "no pipe, no redirect, no nohup, no trailing &. The live progress frames are the operator's only view of a run that may spend millions of tokens, and a decorated dispatch buffers them into nothing.";

pub fn marker_path(home: &Path, session_id: &str) -> PathBuf {
    session_dir(home, session_id).join("skill-ack")
}

pub fn grouping_marker_path(home: &Path, session_id: &str) -> PathBuf {
    session_dir(home, session_id).join("grouping-ack")
}

pub fn shape_marker_path(home: &Path, session_id: &str) -> PathBuf {
    session_dir(home, session_id).join("shape-ack")
}

struct MarkerState {
    exists: bool,
    spent: bool,
}

fn read_marker(marker: &Path, home: &Path) -> MarkerState {
    let Ok(raw) = fs::read_to_string(marker) else {
        return MarkerState {
            exists: false,
            spent: false,
        };
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return MarkerState {
            exists: true,
            spent: false,
        };
    };
    let Some(token) = parsed
        .as_object()
        .and_then(|o| o.get("token"))
        .and_then(Value::as_str)
    else {
        return MarkerState {
            exists: true,
            spent: false,
        };
    };
    let expired = fs::metadata(marker)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .is_some_and(|d| now_ms() - d.as_millis() as i64 > SPENT_MAX_AGE_MS);
    MarkerState {
        exists: true,
        spent: is_spent(home, token) || expired,
    }
}

struct Decision {
    block: bool,
    reason: Option<String>,
    clear_marker: bool,
    record_token: Option<String>,
}

fn gate_dispatch(
    cmd: &str,
    run_in_background: bool,
    marker_exists: bool,
    marker_spent: bool,
    grouping_exists: bool,
    shape_exists: bool,
    standing_mode: bool,
    codex: bool,
) -> Decision {
    if !dispatch_run_re().is_match(cmd) {
        return Decision {
            block: false,
            reason: None,
            clear_marker: false,
            record_token: None,
        };
    }
    let token = confirm_token(cmd);
    let confirmed = token.is_some();

    if !marker_exists || marker_spent {
        return Decision {
            block: true,
            reason: Some(format!("A swarm run requires the swarm skill. {SKILL_HINT}")),
            clear_marker: marker_spent,
            record_token: None,
        };
    }

    let mut missing = Vec::new();
    if !grouping_exists {
        missing.push("swarm:orchestrating-agents");
    }
    if !shape_exists {
        missing.push("swarm:executing-swarms");
    }
    if !missing.is_empty() {
        return Decision {
            block: true,
            reason: Some(format!(
                "A swarm run requires {} to have been invoked this session. {GROUPING_WHY}.",
                missing.join(" and ")
            )),
            clear_marker: false,
            record_token: None,
        };
    }

    let bare_hint = format!(
        "Dispatch the engine BARE via Bash with run_in_background: true — {UNDECORATED} \"Keeping the tool result tidy\" is already solved by run_in_background: the frames never enter the transcript."
    );
    let codex_bare_hint = format!("Dispatch the engine BARE — {UNDECORATED}");

    if confirmed {
        let mut offences = Vec::new();
        if cmd.contains('|') {
            offences.push("a pipe (|)");
        }
        if has_redirect(cmd) {
            offences.push("a redirect (> / >> / 2>&1)");
        }
        if has_nohup(cmd) {
            offences.push("nohup");
        }
        if has_trailing_amp(cmd) {
            offences.push("a trailing & (shell background)");
        }
        if !offences.is_empty() {
            let hint = if codex { &codex_bare_hint } else { &bare_hint };
            return Decision {
                block: true,
                reason: Some(format!(
                    "This swarm dispatch is decorated with {}. {hint}",
                    offences.join(" and ")
                )),
                clear_marker: false,
                record_token: None,
            };
        }
    }

    if confirmed && !codex && !run_in_background {
        return Decision {
            block: true,
            reason: Some(format!(
                "This swarm dispatch is in the foreground: it will block the session for the length of the run and bury the live frames in a tool result — the same harm as a pipe. Re-issue it with run_in_background: true. {bare_hint}"
            )),
            clear_marker: false,
            record_token: None,
        };
    }

    Decision {
        block: false,
        reason: None,
        clear_marker: false,
        record_token: if confirmed && !standing_mode {
            token
        } else {
            None
        },
    }
}

fn touch_session_activity(home: &Path, session_id: &str) {
    let _ = with_session_write(home, session_id, || {
        let dir = session_dir(home, session_id);
        fs::create_dir_all(&dir)?;
        // Touch mtime via a zero-cost file create+remove or set_modified if available.
        let _ = fs::File::options()
            .write(true)
            .open(&dir)
            .and_then(|f| f.set_modified(std::time::SystemTime::now()));
        Ok(())
    });
}

fn settle_marker(decision: &Decision, marker: &Path, home: &Path, session_id: &str) -> bool {
    if let Some(ref token) = decision.record_token {
        let body = json!({ "token": token }).to_string();
        return with_session_write(home, session_id, || fsx::write_text_atomic(marker, &body));
    }
    if decision.clear_marker {
        let _ = with_session_write(home, session_id, || {
            let _ = fs::remove_file(marker);
            Ok(())
        });
    }
    true
}

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let Some(payload) = input::parse_json(&raw) else {
        return Outcome::silent();
    };
    let session_id = input::session_id(&payload);
    if session_id.is_empty() {
        return Outcome::silent();
    }
    let home = ctx.state_dir();
    let cmd = payload
        .get("tool_input")
        .and_then(|ti| ti.get("command"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let run_in_bg = payload
        .get("tool_input")
        .and_then(|ti| ti.get("run_in_background"))
        .and_then(Value::as_bool)
        == Some(true);

    let marker = marker_path(home, &session_id);
    if dispatch_run_re().is_match(cmd) {
        touch_session_activity(home, &session_id);
    }
    let state = read_marker(&marker, home);
    let standing = fsx::read_json(&ctx.config_path())
        .and_then(|c| c.get("swarm")?.get("always")?.as_bool())
        == Some(true);

    let decision = gate_dispatch(
        cmd,
        run_in_bg,
        state.exists && !state.spent,
        state.spent,
        grouping_marker_path(home, &session_id).exists(),
        shape_marker_path(home, &session_id).exists(),
        standing,
        input::is_codex_payload(&payload),
    );

    let consumed = settle_marker(&decision, &marker, home, &session_id);

    if decision.block {
        return Outcome::json_bare(&claude_deny(decision.reason.as_deref().unwrap_or("")), 0);
    }
    if decision.record_token.is_some() && !consumed {
        return Outcome::json_bare(
            &claude_deny(
                "The swarm skill acknowledgement could not be recorded: another hook holds the session marker lock. Nothing was spent — re-issue the same dispatch.",
            ),
            0,
        );
    }
    Outcome::silent()
}
