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

fn low_memory_io(mb: u64) -> Io {
    let mut io = Io::live();
    io.free_mem_mb_override = Some(std::sync::Arc::new(std::sync::atomic::AtomicU64::new(mb)));
    io
}

#[tokio::test]
async fn one_leaf_of_a_batch_starts_below_the_memory_floor() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-floor").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["slow:800", "slow:800", "slow:800"] }));
    let tasks = json!([
        leaf(&dir, "one", "ALPHA"),
        leaf(&dir, "two", "ALPHA"),
        leaf(&dir, "three", "ALPHA")
    ]);
    let started = std::time::Instant::now();
    let out = run_cfg(
        &dir,
        &shim,
        &tasks,
        &low_memory_io(100),
        false,
        &[],
        &json!({ "concurrency": 3, "minFreeMemMb": 512, "valveFreeMemMb": 0 }),
    )
    .await
    .unwrap();

    assert!(out.ok);
    assert_eq!(calls(&dir).len(), 3);
    assert!(
        started.elapsed() >= std::time::Duration::from_millis(2_000),
        "a batch below the floor runs one leaf at a time: {:?}",
        started.elapsed()
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn the_valve_stops_at_most_one_leaf_per_heartbeat() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-valve-beat").unwrap();
    let shim = write_shim(
        &dir,
        &json!({ "alpha": ["slow:2600", "slow:2600", "slow:2600", "slow:2600", "slow:2600", "slow:2600"] }),
    );
    let tasks = json!([
        leaf(&dir, "one", "ALPHA"),
        leaf(&dir, "two", "ALPHA"),
        leaf(&dir, "three", "ALPHA"),
        leaf(&dir, "four", "ALPHA"),
        leaf(&dir, "five", "ALPHA"),
        leaf(&dir, "six", "ALPHA")
    ]);
    let started = std::time::Instant::now();
    let out = run_cfg(
        &dir,
        &shim,
        &tasks,
        &low_memory_io(100),
        false,
        &[],
        &json!({ "concurrency": 6, "minFreeMemMb": 0, "valveFreeMemMb": 512, "heartbeatSecs": 5 }),
    )
    .await
    .unwrap();
    let elapsed_ms = started.elapsed().as_millis() as u64;

    assert!(out.ok);
    let parks = log_events(&dir, "memory-valve").len();
    let beats = elapsed_ms / 5_000 + 1;
    assert!(parks >= 1, "the valve did stop a leaf under pressure");
    assert!(parks as u64 <= beats, "at most one stop per heartbeat: {parks} stops in {elapsed_ms}ms");
    let _ = fs::remove_dir_all(&dir);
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
