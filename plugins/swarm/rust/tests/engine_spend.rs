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

const CLAUDE_SHIM: &str = r#"
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: process.argv.includes("resume") ? process.argv[process.argv.indexOf("resume") + 1] : "c-1", model: "claude-sonnet-5-6", apiKeySource: "api_key" }));
console.log(JSON.stringify({ type: "result", subtype: "success", result: "worked", num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.02, apiKeySource: "api_key" }));
"#;

/// A Claude CLI stand-in whose transcript says it was billed on a real key.
fn write_claude_shim(dir: &std::path::Path) -> std::path::PathBuf {
    let js = dir.join("claude_shim.mjs");
    fs::write(&js, CLAUDE_SHIM).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("claude_shim.sh");
        fs::write(&p, format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", js.display())).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }
    #[cfg(windows)]
    {
        let p = dir.join("claude_shim.cmd");
        fs::write(&p, format!("@ECHO off\r\nnode \"{}\" %*\r\n", js.display())).unwrap();
        p
    }
}

fn claude_leaf(dir: &std::path::Path, id: &str) -> Value {
    json!({
        "id": id,
        "cwd": dir.to_string_lossy().replace('\\', "/"),
        "prompt": "work",
        "provider": "claude",
        "model": "claude-sonnet-5-6"
    })
}

fn cost_warn_rows(dir: &std::path::Path) -> Vec<Value> {
    log_events(dir, "cost-warn")
}

#[tokio::test]
async fn the_cost_warning_fires_once_after_two_leaves_when_tokens_pass_the_limit() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-tokens").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "ok", "ok"] }));
    let tasks = json!([
        leaf(&dir, "one", "ALPHA"),
        leaf(&dir, "two", "ALPHA"),
        leaf(&dir, "three", "ALPHA")
    ]);
    let out = run_cfg(
        &dir,
        &shim,
        &tasks,
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "costWarnTokens": 1, "display": { "money": true } }),
    )
    .await
    .unwrap();

    assert!(out.ok);
    let rows = cost_warn_rows(&dir);
    assert_eq!(rows.len(), 1, "the warning fires once: {rows:?}");
    assert_eq!(rows[0]["unit"], "tokens", "a run with no real-key bill is judged by tokens");
    assert!(
        !rows[0]["text"].as_str().unwrap_or("").contains('$'),
        "no dollar figure without a real-key bill: {}",
        rows[0]["text"]
    );

    // One finished leaf is not enough to project a run.
    let single = swarm::temp_dir::swarm_temp_dir("spend-cost-single").unwrap();
    let shim1 = write_shim(&single, &json!({ "alpha": ["ok"] }));
    run_cfg(
        &single,
        &shim1,
        &json!([leaf(&single, "one", "ALPHA")]),
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "costWarnTokens": 1 }),
    )
    .await
    .unwrap();
    assert!(cost_warn_rows(&single).is_empty(), "no projection before two leaves finish");
    let _ = fs::remove_dir_all(&single);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cost_warn_false_and_a_real_key_bill_choose_the_unit() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-usd").unwrap();
    let claude = write_claude_shim(&dir);
    let tasks = json!([claude_leaf(&dir, "one"), claude_leaf(&dir, "two")]);
    let base = json!({
        "concurrency": 1,
        "claudePath": claude.to_string_lossy(),
        "providers": { "claude": { "enabled": true } },
        "allowedRoots": [dir.to_string_lossy().replace('\\', "/")]
    });

    let mut usd_cfg = base.clone();
    usd_cfg["display"] = json!({ "money": true });
    usd_cfg["costWarnUsd"] = json!(0.01);
    let out = run_cfg(&dir, &claude, &tasks, &Io::live(), false, &[], &usd_cfg)
        .await
        .unwrap();
    assert!(out.ok);
    let rows = cost_warn_rows(&dir);
    assert_eq!(rows.len(), 1, "one warning: {rows:?}");
    assert_eq!(rows[0]["unit"], "usd", "a real-key bill is judged in dollars");
    assert!(rows[0]["text"].as_str().unwrap_or("").contains('$'));

    let _ = fs::remove_dir_all(&dir);

    // Without display.money the same bill is reported in tokens.
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-nomoney").unwrap();
    let claude = write_claude_shim(&dir);
    let tasks = json!([claude_leaf(&dir, "one"), claude_leaf(&dir, "two")]);
    let mut cfg = base.clone();
    cfg["claudePath"] = json!(claude.to_string_lossy());
    cfg["allowedRoots"] = json!([dir.to_string_lossy().replace('\\', "/")]);
    cfg["providers"] = json!({ "claude": { "enabled": true } });
    cfg["costWarnTokens"] = json!(1);
    let out = run_cfg(&dir, &claude, &tasks, &Io::live(), false, &[], &cfg)
        .await
        .unwrap();
    assert!(out.ok);
    let rows = cost_warn_rows(&dir);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["unit"], "tokens");
    assert!(!rows[0]["text"].as_str().unwrap_or("").contains('$'));
    let _ = fs::remove_dir_all(&dir);

    // costWarn: false turns it off.
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-off").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "ok"] }));
    run_cfg(
        &dir,
        &shim,
        &json!([leaf(&dir, "one", "ALPHA"), leaf(&dir, "two", "ALPHA")]),
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "costWarn": false, "costWarnTokens": 1 }),
    )
    .await
    .unwrap();
    assert!(cost_warn_rows(&dir).is_empty(), "costWarn: false turns the warning off");
    let _ = fs::remove_dir_all(&dir);
}

fn write_claude_usage(dir: &std::path::Path, fetched_at: i64, exhausted: bool, percent: f64) {
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let row = json!({
        "fetchedAt": fetched_at as f64,
        "result": {
            "provider": "anthropic",
            "limits": [{ "kind": "session", "percent": percent }],
            "exhausted": exhausted
        }
    });
    fs::write(home.join("quota-cache.json"), row.to_string()).unwrap();
}

fn write_codex_usage(dir: &std::path::Path, fetched_at: i64, percent: f64) {
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    let row = json!({
        "fetchedAt": fetched_at as f64,
        "result": {
            "provider": "codex",
            "buckets": [{
                "kind": "rate-limit",
                "limitId": "primary",
                "primary": { "usedPercent": percent, "windowDurationMins": 300 }
            }]
        }
    });
    fs::write(home.join("codex-usage.json"), row.to_string()).unwrap();
}

fn claude_task(dir: &std::path::Path, id: &str, model: &str) -> Value {
    json!({
        "id": id,
        "cwd": dir.to_string_lossy().replace('\\', "/"),
        "prompt": "work",
        "provider": "claude",
        "model": model
    })
}

#[tokio::test]
async fn a_live_exhausted_reading_refuses_before_any_leaf_starts() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-preflight-live").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    write_claude_usage(&dir, swarm::clock::now_ms(), true, 100.0);
    let tasks = json!([claude_task(&dir, "one", "claude-sonnet-5-6")]);

    let missing = dir.join("no-claude");
    let err = run_cfg(
        &dir,
        &shim,
        &tasks,
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "claudePath": missing.to_string_lossy() }),
    )
    .await
    .unwrap_err();

    assert!(err.contains("exhausted"), "the refusal names the reading: {err}");
    assert!(!dir.join("run").join("results").join("one.json").exists(), "no leaf started");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_stale_reading_and_a_high_reading_only_warn() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-preflight-stale").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "ok"] }));
    let tasks = json!([leaf(&dir, "one", "ALPHA"), leaf(&dir, "two", "ALPHA")]);
    write_codex_usage(&dir, swarm::clock::now_ms() - 600_000, 100.0);
    let out = run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();
    assert!(out.ok, "a stale reading must not stop the run");
    assert_eq!(log_events(&dir, "quota-warn").len(), 1, "it warns about the stale reading");

    let dir = swarm::temp_dir::swarm_temp_dir("spend-preflight-80").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    write_codex_usage(&dir, swarm::clock::now_ms(), 80.0);
    let out = run_cfg(
        &dir,
        &shim,
        &json!([leaf(&dir, "one", "ALPHA")]),
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1 }),
    )
    .await
    .unwrap();
    assert!(out.ok, "80% only warns and carries on");
    assert_eq!(log_events(&dir, "quota-warn").len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn quota_preflight_false_never_reads_usage() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-preflight-off").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    write_claude_usage(&dir, swarm::clock::now_ms(), true, 100.0);
    let tasks = json!([claude_task(&dir, "one", "claude-sonnet-5-6")]);
    let missing = dir.join("no-claude");
    let out = run_cfg(
        &dir,
        &shim,
        &tasks,
        &Io::live(),
        false,
        &[],
        &json!({
            "concurrency": 1,
            "quotaPreflight": false,
            "claudePath": missing.to_string_lossy()
        }),
    )
    .await
    .expect("an exhausted reading is ignored");

    assert!(!out.ok, "the leaf was dispatched, then failed on the missing binary");
    assert!(log_events(&dir, "quota-warn").is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_first_quota_hit_marks_waiting_leaves_on_its_provider_only() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-quota-marks").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["quota", "ok", "ok"] }));
    let mut with_fallback = leaf(&dir, "c", "ALPHA");
    with_fallback["fallbackModel"] = json!("gpt-6-mini");
    let missing = dir.join("no-claude");
    let tasks = json!([
        leaf(&dir, "q", "ALPHA"),
        leaf(&dir, "b", "ALPHA"),
        with_fallback,
        claude_task(&dir, "other", "claude-sonnet-5-6")
    ]);
    let out = run_cfg(
        &dir,
        &shim,
        &tasks,
        &Io::live(),
        false,
        &[],
        &json!({ "concurrency": 1, "claudePath": missing.to_string_lossy() }),
    )
    .await
    .unwrap();

    assert_eq!(task_row(&out.summary, "b")["state"], "quota", "a waiting leaf on the hit provider is marked");
    assert_eq!(task_row(&out.summary, "c")["state"], "ok", "a leaf with a fallback is left alone");
    assert_ne!(task_row(&out.summary, "other")["state"], "quota", "another provider is left alone");
    assert_eq!(calls(&dir).len(), 2, "q hit the limit and c ran; b never did");
    let _ = fs::remove_dir_all(&dir);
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
