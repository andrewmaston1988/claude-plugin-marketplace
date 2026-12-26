//! The page a run brings and the answers that page is given.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::http::{Request, Response};
use crate::results::store::read_manifest;
use crate::runlog;
use crate::serve::api_types::{LeafAnswer, RunAnswers, RunTemplate};
use crate::serve::model::ModelHost;
use crate::serve::routes::{RouteConfig, not_found};
use crate::serve::serve_now_ms;

fn send<T: serde::Serialize>(body: &T) -> Response {
    match serde_json::to_value(body) {
        Ok(v) => Response::json(200, &v),
        Err(_) => Response::json(500, &json!({ "error": "internal" })),
    }
}

/// Sent as JSON, so opening the address never runs the page beside the access code.
pub fn template(dir: &Path, cfg: &RouteConfig) -> Response {
    let named = read_manifest(dir).and_then(|m| m.get("template").cloned());
    let found = named.and_then(|t| {
        let page = crate::template::load(&cfg.state_dir, t.get("use")?.as_str()?)?;
        let reads = t.get("reads")?.as_array()?.iter().filter_map(|r| r.as_str().map(str::to_string)).collect();
        Some(RunTemplate { title: page.title, html: page.html, reads })
    });
    found.map_or_else(not_found, |t| send(&t))
}

fn answer(stored: &Value) -> LeafAnswer {
    let text = |key: &str| stored.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
    LeafAnswer {
        ok: stored.get("ok").and_then(Value::as_bool).unwrap_or(false),
        output: stored.get("output").cloned().unwrap_or(Value::Null),
        error: text("error"),
        error_code: text("errorCode"),
    }
}

/// `?ids=a,b`: the answers of those agents. An id the run does not have, or whose stored result
/// belongs to an earlier attempt, is left out. The run's log is read once for all of them.
pub fn answers(dir: &Path, req: &Request, cfg: &RouteConfig) -> Response {
    let Some(run) = runlog::read_run_with_quiet(dir, serve_now_ms(), cfg.quiet_warn_ms, cfg.heartbeat_ms) else {
        return not_found();
    };
    let states: HashMap<&str, &crate::task_state::TaskState> =
        run.tasks.iter().map(|t| (t.id.as_str(), &t.state)).collect();
    let ids = req.query_get("ids").unwrap_or_default();
    let answers = ids
        .split(',')
        .collect::<HashSet<_>>()
        .into_iter()
        .filter_map(|id| {
            let state = states.get(id)?;
            let stored = ModelHost::stored_result(dir, id)?;
            (!runlog::result_outdated(Some(*state), Some(&stored))).then(|| (id.to_string(), answer(&stored)))
        })
        .collect();
    send(&RunAnswers { answers })
}

#[cfg(test)]
#[path = "routes_template_tests.rs"]
mod tests;
