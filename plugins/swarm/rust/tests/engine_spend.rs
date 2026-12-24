//! Quota and spend behaviour: retries, fallbacks, preflight, the cost warning and the memory floor.
use serde_json::{Value, json};
use std::fs;

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, log_events, run_cfg, write_shim};

fn task_row<'a>(summary: &'a Value, id: &str) -> &'a Value {
    summary["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap_or_else(|| panic!("no summary row for {id}"))
}

fn retry_notes(dir: &std::path::Path) -> Vec<String> {
    log_events(dir, "activity")
        .iter()
        .filter_map(|r| r["activity"].as_str().map(str::to_string))
        .filter(|a| a.starts_with("retry "))
        .collect()
}

#[tokio::test]
async fn a_leaf_that_retried_and_fell_back_sums_every_attempt() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-attempts").unwrap();
    let shim = write_shim(
        &dir,
        &json!({ "alpha": ["slowrate:150", "slowrate:150", "slowrate:150"] }),
    );
    let mut t = leaf(&dir, "alpha", "ALPHA");
    t["fallbackModel"] = json!("gpt-6-mini");
    let out = run_cfg(
        &dir,
        &shim,
        &json!([t]),
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "retry": { "backoffMs": 0 } }),
    )
    .await
    .unwrap();

    assert!(out.ok);
    let row = task_row(&out.summary, "alpha");
    assert_eq!(calls(&dir).len(), 4, "three rate-limited attempts and the fallback one");
    assert_eq!(row["tokens"]["input"], json!(4), "each attempt's input tokens are kept");
    assert_eq!(row["tokens"]["output"], json!(4), "each attempt's output tokens are kept");
    assert_eq!(row["numTurns"], json!(4), "each attempt's turn is kept");
    assert!(
        row["durationMs"].as_u64().unwrap_or(0) >= 450,
        "the retried leaf keeps the time every attempt ran: {row}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn repeated_rate_limits_reach_the_fallback_with_growing_waits() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-rl-fallback").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["rate", "rate", "rate"] }));
    let mut t = leaf(&dir, "alpha", "ALPHA");
    t["fallbackModel"] = json!("gpt-6-mini");
    let out = run_cfg(
        &dir,
        &shim,
        &json!([t]),
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "retry": { "backoffMs": 1000 } }),
    )
    .await
    .unwrap();

    assert!(out.ok);
    assert_eq!(calls(&dir).len(), 4, "two retries, then the fallback attempt");
    assert_eq!(log_events(&dir, "fallback").len(), 1, "a rate limit alone must reach the fallback");
    assert_eq!(
        retry_notes(&dir),
        ["retry 1/2 in 1s", "retry 2/2 in 3s"],
        "each wait is three times the last"
    );
    let _ = fs::remove_dir_all(&dir);
}
