use crate::config;
use crate::hook::ctx::Ctx;
use crate::hook::input;
use crate::hook::output::Outcome;
use crate::port_nudge::{is_port_payload, run_port_nudge, write_port_marker};

pub fn run_with_stdin(ctx: &Ctx, stdin_opt: Option<&str>) -> Outcome {
    let Some(payload) = input::read_json_payload(stdin_opt) else {
        return Outcome::silent();
    };
    if !is_port_payload(&payload, ctx) {
        return Outcome::silent();
    }
    let Ok(cfg) = config::load(&ctx.plugin_root, ctx.state_dir(), None) else {
        return Outcome::silent();
    };
    let Some((out, dirs, session_id)) = run_port_nudge(ctx, &payload, &cfg, 20_000) else {
        return Outcome::silent();
    };
    Outcome::json_line(&out, 0).with_after_write(move || {
        for dir in dirs {
            write_port_marker(&dir, &session_id);
        }
    })
}
