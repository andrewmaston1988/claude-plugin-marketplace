//! What a provider's usage reading does to a run: refuse it, warn, or hold leaves back.
use serde_json::{Value, json};
use std::fs;

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{
    binary_run, calls, init_repo, leaf, log_events, mark_stale, merged_config, result, run_cfg, seed_list,
    store_result, task_row, write_shim,
};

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

/// The part of `swarm run` that needs the provider: a saved reading too old to refuse on is read again.
#[test]
fn an_out_of_date_reading_is_read_again_before_the_run_is_judged() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-refresh").unwrap();
    let shim = write_shim(&dir, &json!({}));
    let home = dir.join("home");
    let plan = json!({ "tasks": [leaf(&dir, "one", "ALPHA")] });
    let percent = |cfg: &Value| {
        let read = swarm::cli::usage_cmd::read_all_provider_usage(cfg, &home, Some("codex"), false);
        (read[0].provenance.clone(), read[0].limits.iter().map(|l| l.percent).fold(0.0, f64::max))
    };
    let cfg = merged_config(&dir, &shim, &json!({}));

    write_codex_usage(&dir, swarm::clock::now_ms() - 600_000, 10.0);
    swarm::scheduler::preflight::refresh_usage(&cfg, &home, &plan);
    assert_eq!(percent(&cfg), ("stale".to_string(), 10.0), "a failed read keeps the old reading");

    fs::write(dir.join("usage.json"), "100").unwrap();
    let off = merged_config(&dir, &shim, &json!({ "quotaPreflight": false }));
    swarm::scheduler::preflight::refresh_usage(&off, &home, &plan);
    assert_eq!(percent(&cfg).1, 10.0, "quotaPreflight: false reads nothing");

    swarm::scheduler::preflight::refresh_usage(&cfg, &home, &plan);
    let (provenance, used) = percent(&cfg);
    assert_ne!(provenance, "stale");
    assert_eq!(used, 100.0, "the run is judged on what the provider says now");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_exhausted_provider_also_refuses_a_fan_out_before_it_expands() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-preflight-fanout").unwrap();
    let shim = write_shim(&dir, &json!({}));
    write_claude_usage(&dir, swarm::clock::now_ms(), true, 100.0);
    let mut fan = claude_task(&dir, "fan", "claude-sonnet-5-6");
    fan["after"] = json!(["list"]);
    fan["forEach"] = json!({ "from": "list", "path": "", "maxItems": 3 });
    let tasks = json!([leaf(&dir, "list", "ALPHA"), fan]);
    let missing = dir.join("no-claude");
    let extra = json!({ "claudePath": missing.to_string_lossy() });
    let err = run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &extra).await.unwrap_err();
    assert!(err.contains("fan"), "the refusal names the fan-out: {err}");
    assert!(calls(&dir).is_empty(), "the leaf above it did not start either");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_quota_hit_holds_back_a_fan_out_that_has_not_expanded() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-quota-fanout").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["answer:[1,2]", "quota"] }));
    let mut second = leaf(&dir, "second", "ALPHA");
    second["after"] = json!(["list"]);
    let mut fan = leaf(&dir, "fan", "ALPHA {{item}}");
    // Waits on `gate`, still pending when the limit is hit.
    fan["after"] = json!(["list", "gate"]);
    fan["forEach"] = json!({ "from": "list", "path": "", "maxItems": 3 });
    let mut gate = leaf(&dir, "gate", "ALPHA");
    gate["after"] = json!(["second"]);
    let tasks = json!([leaf(&dir, "list", "ALPHA"), second, gate, fan]);
    let out = run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &json!({ "concurrency": 1 }))
        .await
        .unwrap();
    assert_eq!(task_row(&out.summary, "fan")["state"], "quota");
    assert_eq!(calls(&dir).len(), 2);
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

#[tokio::test]
async fn an_old_claude_reading_warns_and_a_refused_run_leaves_the_log_alone() {
    let dir = swarm::temp_dir::swarm_temp_dir("spend-claude-stale").unwrap();
    let shim = write_shim(&dir, &json!({}));
    let tasks = json!([claude_task(&dir, "one", "claude-sonnet-5-6")]);
    let extra = json!({ "claudePath": dir.join("no-claude").to_string_lossy() });
    write_claude_usage(&dir, 1_000, true, 100.0);
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &extra).await.unwrap();
    assert_eq!(log_events(&dir, "quota-warn").len(), 1, "an old Claude reading warns like any other");
    let starts = log_events(&dir, "run-start").len();
    write_claude_usage(&dir, swarm::clock::now_ms(), true, 100.0);
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &extra).await.unwrap_err();
    assert_eq!(log_events(&dir, "run-start").len(), starts, "a refused run never started");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn swarm_run_reads_usage_again_before_it_judges_the_run() {
    let dir = swarm::temp_dir::swarm_temp_dir("usage-binary").unwrap();
    let shim = write_shim(&dir, &json!({}));
    init_repo(&dir.join("repo"));
    write_codex_usage(&dir, swarm::clock::now_ms() - 600_000, 10.0);
    fs::write(dir.join("usage.json"), "100").unwrap();
    let out = binary_run(&dir, &dir.join("repo"), &shim).output().unwrap();
    let said = String::from_utf8_lossy(&out.stderr);
    assert!(said.contains("usage is exhausted"), "{said}");
    assert!(calls(&dir).is_empty());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_refused_run_writes_nothing_even_after_a_warning() {
    let dir = swarm::temp_dir::swarm_temp_dir("usage-refused").unwrap();
    let shim = write_shim(&dir, &json!({}));
    write_codex_usage(&dir, swarm::clock::now_ms(), 85.0);
    write_claude_usage(&dir, swarm::clock::now_ms(), true, 100.0);
    let tasks = json!([leaf(&dir, "warned", "ALPHA"), claude_task(&dir, "refused", "claude-sonnet-5-6")]);
    let err = run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &json!({})).await.unwrap_err();
    assert!(err.contains("at or above 80%"), "the refusal still passes on the warning: {err}");
    for file in ["run.log", "manifest.json"] {
        assert!(!dir.join("run").join(file).exists(), "a refused run left {file}");
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_edited_child_plan_leaf_counts_as_unfinished() {
    let dir = swarm::temp_dir::swarm_temp_dir("usage-child-edit").unwrap();
    let shim = write_shim(&dir, &json!({}));
    write_claude_usage(&dir, swarm::clock::now_ms(), true, 100.0);
    let mut plan = json!({ "id": "kids", "childPlan": { "tasks": [claude_task(&dir, "c", "claude-sonnet-5-6")] } });
    let (_, made) = swarm::scheduler::for_each::expand_child_plan(&plan).unwrap();
    let id = made[0]["id"].as_str().unwrap();
    let done = json!({ "id": id, "ok": true, "state": "ok", "output": "x", "key": swarm::task_key::task_key(&made[0]) });
    store_result(&dir.join("run"), id, &done);
    let extra = json!({ "claudePath": dir.join("no-claude").to_string_lossy() });
    run_cfg(&dir, &shim, &json!([plan]), &Io::live(), false, &[], &extra).await.expect("a finished child needs no usage");
    let stored = || fs::read_to_string(dir.join("run/results").join(format!("{id}.json"))).unwrap();
    let log = || fs::read_to_string(dir.join("run/run.log")).unwrap();
    let before = (stored(), log());
    let err = run_cfg(&dir, &shim, &json!([plan]), &Io::live(), true, &[], &extra).await.unwrap_err();
    assert!(err.contains(id), "--force runs the finished child again: {err}");
    assert_eq!((stored(), log()), before, "a refused --force changes nothing");

    plan["childPlan"]["tasks"][0]["prompt"] = json!("other work");
    let err = run_cfg(&dir, &shim, &json!([plan]), &Io::live(), false, &[], &extra).await.unwrap_err();
    assert!(err.contains(id), "{err}");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_child_plan_expanded_after_a_quota_hit_starts_no_leaf() {
    let dir = swarm::temp_dir::swarm_temp_dir("usage-child-late").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["quota"], "beta": ["slow:1500"] }));
    let kids = json!({ "id": "kids", "after": ["slow"], "childPlan": { "tasks": [leaf(&dir, "c", "ALPHA")] } });
    let tasks = json!([leaf(&dir, "slow", "BETA"), leaf(&dir, "hit", "ALPHA"), kids]);
    run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &json!({})).await.unwrap();
    assert_eq!(calls(&dir).len(), 2, "the child met the same limit again");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_that_keeps_its_answer_on_quota_still_holds_the_others_back() {
    let dir = swarm::temp_dir::swarm_temp_dir("usage-kept-holds").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "fail"], "beta": ["ok", "quota"] }));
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
    let out = run_cfg(&dir, &shim, &tasks, &Io::live(), false, &[], &cfg).await.unwrap();
    assert_eq!(task_row(&out.summary, "b")["state"], "ok");
    assert_eq!(task_row(&out.summary, "c")["state"], "quota");
    assert_eq!(calls(&dir).len() - before, 2, "`c` was started into the limit `b` had met");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_answer_to_an_earlier_item_is_not_kept_for_a_new_one() {
    let dir = swarm::temp_dir::swarm_temp_dir("usage-new-item").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "quota"] }));
    let mut each = leaf(&dir, "each", "{{item}}");
    each["forEach"] = json!({ "from": "list" });
    for (item, state) in [("ALPHA one", "ok"), ("ALPHA two", "quota")] {
        let list = seed_list(&dir.join("run"), &json!([item]));
        run_cfg(&dir, &shim, &json!([list, each]), &Io::live(), false, &[], &json!({})).await.unwrap();
        assert_eq!(result(&dir, "each[0]")["state"], state, "for {item}");
        mark_stale(&dir, "each");
    }
    let _ = fs::remove_dir_all(&dir);
}
