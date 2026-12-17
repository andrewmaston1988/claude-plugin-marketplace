use serde_json::Value;

use crate::config;
use crate::grade_nudge::{decide_grade_nudge, ungraded_runs};
use crate::hook::ctx::Ctx;
use crate::hook::nudge::{nudge_output, parse_nudge_event};
use crate::hook::output::Outcome;
use crate::scores::{graded_run_keys, read_rows, scores_path};

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let Some((payload, session_id)) = parse_nudge_event(ctx, stdin_opt) else {
        return Outcome::silent();
    };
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
    let home = ctx.state_dir();
    let rows = read_rows(&scores_path(home));
    let graded = graded_run_keys(&rows, home);
    let runs = ungraded_runs(home, &graded, config::heartbeat_ms(&cfg));
    let Some(reason) = decide_grade_nudge(&cfg, &runs, &graded, &session_id, &ctx.engine_path())
    else {
        return Outcome::silent();
    };
    Outcome::json_line(&nudge_output(&payload, ctx, &reason), 0)
}
