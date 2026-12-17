use serde_json::Value;

use crate::config;
use crate::grade_nudge::{decide_grade_nudge, ungraded_runs};
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::nudge::{nudge_event_for, nudge_output};
use crate::hook::output::Outcome;
use crate::scores::{graded_run_keys, read_rows, scores_path};

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let raw = match stdin_opt {
        Some(s) => s.to_string(),
        None => input::read_stdin(),
    };
    let Some(payload) = input::parse_json(&raw) else {
        return Outcome::silent();
    };
    if input::str_field(&payload, "hook_event_name") != Some(nudge_event_for(&payload, ctx)) {
        return Outcome::silent();
    }
    if input::bool_field(&payload, "stop_hook_active") {
        return Outcome::silent();
    }
    let session_id = input::session_id(&payload);
    if session_id.is_empty() {
        return Outcome::silent();
    }
    let Ok(cfg) = config::load(&ctx.plugin_root, ctx.state_dir(), None) else {
        return Outcome::silent();
    };
    if cfg
        .get("grading")
        .and_then(|g| g.get("enabled"))
        .and_then(Value::as_bool)
        != Some(true)
    {
        return Outcome::silent();
    }
    let heartbeat_secs = cfg
        .get("heartbeatSecs")
        .and_then(Value::as_f64)
        .unwrap_or(15.0);
    let heartbeat_ms = ((heartbeat_secs * 1000.0) as i64).max(50);
    let home = ctx.state_dir();
    let rows = read_rows(&scores_path(home));
    let graded = graded_run_keys(&rows, home);
    let runs = ungraded_runs(home, &graded, heartbeat_ms);
    let Some(reason) = decide_grade_nudge(&cfg, &runs, &graded, &session_id, &ctx.engine_path())
    else {
        return Outcome::silent();
    };
    Outcome::json_line(&nudge_output(&payload, ctx, &reason), 0)
}
