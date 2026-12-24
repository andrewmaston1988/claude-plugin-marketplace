//! Quota and spend behaviour: retries, fallbacks, the cost warning and the memory floor.
use serde_json::{Value, json};
use std::fs;

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, log_events, mark_stale, result, run_cfg, task_row, write_command, write_shim};

fn retry_notes(dir: &std::path::Path) -> Vec<String> {
    log_events(dir, "activity")
        .iter()
        .filter_map(|r| r["activity"].as_str().map(str::to_string))
        .filter(|a| a.starts_with("retry "))
        .collect()
}

/// A Claude CLI stand-in whose transcript says it was billed on a real key.
const CLAUDE_SHIM: &str = r#"
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: process.argv.includes("resume") ? process.argv[process.argv.indexOf("resume") + 1] : "c-1", model: "claude-sonnet-5-6", apiKeySource: "api_key" }));
console.log(JSON.stringify({ type: "result", subtype: "success", result: "worked", num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0.02, apiKeySource: "api_key" }));
"#;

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
async fn the_projection_counts_a_fan_out_at_its_cap() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-fanout").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["answer:[1]", "ok", "ok"] }));
    let mut two = leaf(&dir, "two", "ALPHA");
    two["after"] = json!(["list"]);
    let mut fan = leaf(&dir, "fan", "ALPHA {{item}}");
    fan["after"] = json!(["list", "two"]);
    fan["forEach"] = json!({ "from": "list", "path": "", "maxItems": 20 });
    let tasks = json!([leaf(&dir, "list", "ALPHA"), two, fan]);
    // Two finished leaves cost 4 tokens; with 20 to come the run projects to 44.
    let extra = json!({ "concurrency": 1, "costWarnTokens": 40 });
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &extra).await.unwrap();
    let rows = cost_warn_rows(&dir);
    assert_eq!(rows.len(), 1, "the fan-out's cap is part of the projection");
    assert_eq!(rows[0]["projected"].as_f64(), Some(44.0));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_that_used_nothing_does_not_lower_the_projection() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-idle").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["fail", "ok", "ok", "ok"] }));
    let tasks: Vec<Value> = ["dead", "one", "two", "three"].iter().map(|id| leaf(&dir, id, "ALPHA")).collect();
    let extra = json!({ "concurrency": 1, "costWarnTokens": 1 });
    run_cfg(&dir, &shim, &json!(tasks), &Io::live(), false, &[], &extra).await.unwrap();
    // Judged once two leaves that worked have cost 4 tokens, with one to come.
    assert_eq!(cost_warn_rows(&dir)[0]["projected"].as_f64(), Some(6.0));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn cost_warn_false_and_a_real_key_bill_choose_the_unit() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-cost-usd").unwrap();
    let claude = write_command(&dir, "claude_shim", CLAUDE_SHIM);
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
    let claude = write_command(&dir, "claude_shim", CLAUDE_SHIM);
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
    let held = log_events(&dir, "activity").iter().filter(|r| r["activity"] == "⏸ low memory").count();
    assert!(held > 0, "a held leaf reads as pending with no reason given");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn no_leaf_starts_under_the_valve_even_with_no_floor_set() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-valve-hold").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["slow:300", "slow:300", "slow:300"] }));
    let tasks = json!([leaf(&dir, "one", "ALPHA"), leaf(&dir, "two", "ALPHA"), leaf(&dir, "three", "ALPHA")]);
    let extra = json!({ "concurrency": 3, "minFreeMemMb": 0, "valveFreeMemMb": 512 });
    let out = run_cfg(&dir, &shim, &tasks, &low_memory_io(100), false, &[], &extra).await.unwrap();
    assert!(out.ok);
    assert!(log_events(&dir, "memory-valve").is_empty(), "nothing was started only to be stopped");
    assert_eq!(calls(&dir).len(), 3);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_new_good_answer_that_mentions_a_limit_replaces_the_old_one() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-good-answer").unwrap();
    let shim = write_shim(&dir, &json!({ "beta": ["ok", "answer:the docs say usage limit reached"] }));
    let a = leaf(&dir, "a", "ALPHA");
    let mut b = leaf(&dir, "b", "BETA");
    b["after"] = json!(["a"]);
    let tasks = json!([a, b]);
    let cfg = json!({ "concurrency": 1 });
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &cfg).await.unwrap();
    mark_stale(&dir, "a");
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &cfg).await.unwrap();
    assert_eq!(result(&dir, "b")["output"], "the docs say usage limit reached");
    assert!(log_events(&dir, "kept-ok-on-quota").is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_waiting_leaf_that_keeps_its_answer_shows_ok_in_the_log() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-kept-row").unwrap();
    let shim = write_shim(&dir, &json!({ "beta": ["fail", "quota"] }));
    let after_a = |id: &str, prompt: &str| {
        let mut t = leaf(&dir, id, prompt);
        t["after"] = json!(["a"]);
        t
    };
    let tasks = json!([leaf(&dir, "a", "ALPHA"), after_a("b", "BETA"), after_a("c", "GAMMA")]);
    let cfg = json!({ "concurrency": 1 });
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &cfg).await.unwrap();
    mark_stale(&dir, "a");
    let before = calls(&dir).len();
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &cfg).await.unwrap();
    assert_eq!(calls(&dir).len() - before, 2, "`c` waits behind the limit `b` met");
    let log = fs::read_to_string(dir.join("run").join("run.log")).unwrap();
    let again = &log[log.rfind("\"event\":\"run-start\"").unwrap()..];
    let shown = again.lines().any(|l| l.contains("\"id\":\"c\"") && l.contains("\"state\":\"ok\""));
    assert!(shown, "`c` reads as pending in `status`:\n{again}");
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
    // The whole batch starts with memory to spare, then the machine runs short.
    let io = low_memory_io(4_000);
    let free = io.free_mem_mb_override.clone().unwrap();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1_000));
        free.store(100, std::sync::atomic::Ordering::Relaxed);
    });
    let out = run_cfg(
        &dir,
        &shim,
        &tasks,
        &io,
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
    assert_eq!(result(&dir, "b")["output"], "worked");
    let calls_after_first = calls(&dir).len();

    // Its input re-runs, so the finished leaf runs again — and meets its provider's limit.
    mark_stale(&dir, "a");
    let second = run_cfg(&dir, &shim, &tasks, &io, false, &[], &json!({ "concurrency": 1, "costWarnTokens": 1 }))
        .await
        .unwrap();

    assert!(second.ok);
    assert_eq!(task_row(&second.summary, "b")["state"], "ok", "a finished leaf keeps its ok result");
    assert_eq!(result(&dir, "b")["output"], "worked", "its good answer stays on disk");
    assert_eq!(result(&dir, "b")["stale"], json!(true), "the stale mark stays, so the next run tries it");
    assert_eq!(log_events(&dir, "kept-ok-on-quota").len(), 1);
    assert!(cost_warn_rows(&dir).is_empty(), "a kept answer is not a finished leaf to project from");
    assert_eq!(log_events(&dir, "fallback").len(), 0, "no fallback is spent on a finished leaf");
    assert_eq!(calls(&dir).len(), calls_after_first + 2, "only the rerun, no fallback attempt");

    // --force redoes it cold, so the quota result replaces the old one.
    let forced = run_cfg(&dir, &shim, &tasks, &io, true, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();
    assert_eq!(task_row(&forced.summary, "b")["state"], "quota", "--force replaces the result");
    assert_eq!(result(&dir, "b")["ok"], json!(false));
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
    assert_eq!(result(&dir, "b")["ok"], json!(true));

    let out = run_cfg(&dir, &shim, &tasks, &io, false, &["b".to_string()], &json!({ "concurrency": 1 }))
        .await
        .unwrap();

    assert_eq!(task_row(&out.summary, "b")["state"], "quota", "a redo is cold");
    assert_eq!(result(&dir, "b")["ok"], json!(false));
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

/// The transcript holds a bare 429, as a file listing or an id can.
const BAD_FORMAT_SHIM: &str = r#"
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "c-1", model: "claude-sonnet-5-6" }));
console.log(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "429 let x = 1;" }] } }));
console.log(JSON.stringify({ type: "result", subtype: "error_max_structured_output_retries", is_error: true, num_turns: 5, usage: { input_tokens: 1, output_tokens: 1 } }));
process.exitCode = 1;
"#;

#[tokio::test]
async fn an_answer_the_runner_could_not_format_is_failed_not_rate_limited() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-bad-format").unwrap();
    let claude = write_command(&dir, "claude_shim", BAD_FORMAT_SHIM);
    let shim = write_shim(&dir, &json!({}));
    let extra = json!({ "claudePath": claude.to_string_lossy() });
    let tasks = json!([claude_leaf(&dir, "one")]);
    let out = run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &extra).await.unwrap();
    assert_eq!(task_row(&out.summary, "one")["state"], "failed", "{}", out.summary);
    assert!(retry_notes(&dir).is_empty(), "a retry only fails the same way again");
    let _ = fs::remove_dir_all(&dir);
}
