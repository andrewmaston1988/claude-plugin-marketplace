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

fn mark_stale(dir: &std::path::Path, id: &str) {
    let path = dir.join("run").join("results").join(format!("{id}.json"));
    let mut row: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
    row["stale"] = json!(true);
    fs::write(&path, row.to_string()).unwrap();
}

fn stored(dir: &std::path::Path, id: &str) -> Value {
    let path = dir.join("run").join("results").join(format!("{id}.json"));
    serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap()
}

#[tokio::test]
async fn a_finished_leaf_that_reruns_into_quota_keeps_its_answer() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-kept-ok").unwrap();
    let shim = write_shim(
        &dir,
        &json!({
            "alpha": ["ok", "ok", "ok", "ok"],
            "beta": ["ok", "quota", "quota", "quota"]
        }),
    );
    let a = leaf(&dir, "a", "ALPHA");
    let mut b = leaf(&dir, "b", "BETA");
    b["after"] = json!(["a"]);
    b["fallbackModel"] = json!("gpt-6-mini");
    let tasks = json!([a, b]);
    let io = Io::live();

    run_cfg(&dir, &shim, &tasks, &io, false, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();
    assert_eq!(stored(&dir, "b")["output"], "worked");
    let calls_after_first = calls(&dir).len();

    // Its input re-runs, so the finished leaf runs again — and meets its provider's limit.
    mark_stale(&dir, "a");
    let second = run_cfg(&dir, &shim, &tasks, &io, false, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();

    assert!(second.ok);
    assert_eq!(task_row(&second.summary, "b")["state"], "ok", "a finished leaf keeps its ok result");
    assert_eq!(stored(&dir, "b")["output"], "worked", "its good answer stays on disk");
    assert_eq!(stored(&dir, "b")["stale"], json!(true), "the stale mark stays, so the next run tries it");
    assert_eq!(log_events(&dir, "kept-ok-on-quota").len(), 1);
    assert_eq!(log_events(&dir, "fallback").len(), 0, "no fallback is spent on a finished leaf");
    assert_eq!(calls(&dir).len(), calls_after_first + 2, "only the rerun, no fallback attempt");

    // --force redoes it cold, so the quota result replaces the old one.
    let forced = run_cfg(&dir, &shim, &tasks, &io, true, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();
    assert_eq!(task_row(&forced.summary, "b")["state"], "quota", "--force replaces the result");
    assert_eq!(stored(&dir, "b")["ok"], json!(false));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_named_by_redo_ends_quota_instead_of_keeping_its_answer() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-redo-quota").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"], "beta": ["ok", "quota"] }));
    let a = leaf(&dir, "a", "ALPHA");
    let mut b = leaf(&dir, "b", "BETA");
    b["after"] = json!(["a"]);
    let tasks = json!([a, b]);
    let io = Io::live();

    run_cfg(&dir, &shim, &tasks, &io, false, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();
    assert_eq!(stored(&dir, "b")["ok"], json!(true));

    let out = run_cfg(&dir, &shim, &tasks, &io, false, &["b".to_string()], &json!({ "concurrency": 1 }))
        .await
        .unwrap();

    assert_eq!(task_row(&out.summary, "b")["state"], "quota", "a redo is cold");
    assert_eq!(stored(&dir, "b")["ok"], json!(false));
    assert_eq!(log_events(&dir, "kept-ok-on-quota").len(), 0);
    let _ = fs::remove_dir_all(&dir);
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
