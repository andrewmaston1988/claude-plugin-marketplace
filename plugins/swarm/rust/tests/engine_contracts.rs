//! What a leaf must keep, and what it must be told, when it settles: its partial answer,
//! its read credit, its parsed output, and the environment a guarded leaf runs in.
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

use swarm::git::RepoLookup;
use swarm::governance::GovernanceIo;
use swarm::io::Io;
use swarm::results::lock::{ENGINE_LOCK_FILE, claim_engine, release_engine};
use swarm::scheduler::run_task::run_task;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, rows, run, write_shim};

fn result(dir: &Path, id: &str) -> Value {
    let p = dir.join("run/results").join(format!("{id}.json"));
    serde_json::from_str(&fs::read_to_string(&p).unwrap_or_default()).unwrap_or(Value::Null)
}

fn gov(home: &Path) -> GovernanceIo<'static> {
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    GovernanceIo {
        home: home.to_path_buf(),
        tree_roots: vec![],
        repo_lookup: &LOOKUP,
        retry_delay_ms: 0,
    }
}

fn codex_cfg(dir: &Path, shim: &Path) -> Value {
    let root = dir.to_string_lossy().replace('\\', "/");
    json!({
        "concurrency": 2,
        "allowedRoots": [root],
        "providers": { "codex": { "enabled": true, "path": shim.to_string_lossy(), "allowedRoots": [root] } }
    })
}

fn ten_lines() -> String {
    (1..=10).map(|i| format!("l{i}\n")).collect()
}

#[tokio::test]
async fn a_leaf_that_read_nothing_fails_after_four_reasks() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-idle").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": [] }));
    fs::write(dir.join("source.txt"), "one\ntwo\nthree\n").unwrap();
    let mut t = leaf(&dir, "reader", "read source.txt");
    t["mustRead"] = json!(["source.txt"]);
    run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    let res = result(&dir, "reader");
    assert_eq!(res["ok"], json!(false), "an idling leaf must not pass: {res}");
    assert_eq!(res["coverage"]["status"], json!("incomplete"));
    assert_eq!(res["coverage"]["creditedLines"], json!(0));
    assert_eq!(calls(&dir).len(), 5, "the first attempt plus four coverage re-asks");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_partial_read_stays_ok_with_a_warning() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-partial").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["read:source.txt#1,5"] }));
    fs::write(dir.join("source.txt"), ten_lines()).unwrap();
    let mut t = leaf(&dir, "reader", "read source.txt");
    t["mustRead"] = json!(["source.txt"]);
    run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    let res = result(&dir, "reader");
    assert_eq!(res["ok"], json!(true), "a partial read is a warning, not a failure: {res}");
    assert_eq!(res["coverage"]["status"], json!("incomplete"));
    assert_eq!(res["coverage"]["creditedLines"], json!(5));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_unreadable_transcript_is_never_a_failure() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-unparseable").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": [] }));
    fs::create_dir_all(dir.join("run/results/reader.log")).unwrap();
    fs::write(dir.join("source.txt"), "one\ntwo\nthree\n").unwrap();
    let mut t = leaf(&dir, "reader", "read source.txt");
    t["mustRead"] = json!(["source.txt"]);
    run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    let res = result(&dir, "reader");
    assert_eq!(res["ok"], json!(true), "an unreadable transcript is the engine's gap: {res}");
    assert_eq!(res["coverage"]["status"], json!("unparseable"));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_without_returns_exposes_plain_and_fenced_json_to_foreach() {
    for answer in ["answer:[\"a\",\"b\"]", "answer:```json\n[\"a\",\"b\"]\n```"] {
        let dir = swarm::temp_dir::swarm_temp_dir("contract-output-json").unwrap();
        let shim = write_shim(&dir, &json!({ "alpha": [answer] }));
        let src = leaf(&dir, "src", "list two");
        let mut fan = leaf(&dir, "fan", "item {{item}}");
        fan["forEach"] = json!({ "from": "src" });
        run(&dir, &shim, &json!([src, fan]), &Io::live(), false, &[]).await;

        let src_res = result(&dir, "src");
        assert_eq!(src_res["outputJson"], json!(["a", "b"]), "for {answer}: {src_res}");
        assert!(result(&dir, "fan[0]").is_object(), "forEach ran no clone for {answer}");
        assert!(result(&dir, "fan[1]").is_object(), "forEach ran one clone for {answer}");
        assert_eq!(calls(&dir).len(), 3, "the source plus two clones for {answer}");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn prose_gets_no_output_json_and_a_foreach_over_it_fails() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-prose").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["answer:no array here"] }));
    let src = leaf(&dir, "src", "answer in prose");
    let mut fan = leaf(&dir, "fan", "item {{item}}");
    fan["forEach"] = json!({ "from": "src" });
    run(&dir, &shim, &json!([src, fan]), &Io::live(), false, &[]).await;

    let src_res = result(&dir, "src");
    assert_eq!(src_res["ok"], json!(true));
    assert!(src_res.get("outputJson").is_none(), "prose must not become JSON: {src_res}");
    assert_eq!(result(&dir, "fan")["state"], json!("failed"));
    assert_eq!(calls(&dir).len(), 1);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_timed_out_leaf_keeps_its_partial_answer() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-timeout").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["hang"] }));
    let mut t = leaf(&dir, "slow", "do work");
    t["timeoutMs"] = json!(2000);
    run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    let res = result(&dir, "slow");
    assert_eq!(res["state"], json!("failed:timeout"));
    let output = res["output"].as_str().unwrap_or_default();
    assert!(output.contains("timed out after 2000ms"), "no timeout reason: {output}");
    assert!(output.contains("worked"), "the partial answer was dropped: {output}");
    assert_eq!(res["rawOutput"], json!("worked"));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn force_empties_the_leaf_log_but_a_resume_keeps_the_earlier_reads() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-force-log").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["read-fail:source.txt#1,3", "ok", "ok"] }));
    fs::write(dir.join("source.txt"), "one\ntwo\nthree\n").unwrap();
    let mut t = leaf(&dir, "reader", "read source.txt");
    t["mustRead"] = json!(["source.txt"]);
    let tasks = json!([t.clone()]);

    run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;
    run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;
    assert_eq!(
        result(&dir, "reader")["coverage"]["status"],
        json!("complete"),
        "a resumed leaf keeps the reads in its own appended transcript"
    );

    run(&dir, &shim, &tasks, &Io::live(), true, &[]).await;
    let forced = result(&dir, "reader");
    assert_eq!(forced["ok"], json!(false), "a forced cold leaf cannot live on old reads: {forced}");
    assert_eq!(forced["coverage"]["creditedLines"], json!(0));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_lost_claim_starts_no_leaf_process() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-claim").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let results_dir = dir.join("run");
    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    fs::remove_file(results_dir.join(ENGINE_LOCK_FILE)).unwrap();

    let io = Io::live();
    let gov = gov(&dir);
    let cfg = codex_cfg(&dir, &shim);
    let res = run_task(
        &leaf(&dir, "alpha", "hello"),
        "hello",
        &cfg,
        &io,
        &dir,
        &results_dir,
        &gov,
        None,
    )
    .await;

    assert!(res.claim_lost.is_some(), "the lost claim was not reported: {res:?}");
    assert!(calls(&dir).is_empty(), "a leaf was started without the run's claim");
    release_engine(&claim);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_result_template_is_capped_and_reported_on_the_leaf_the_log_and_the_closing() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-cap").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["big"] }));
    let src = leaf(&dir, "src", "produce a long answer");
    let mut verifier = leaf(&dir, "verifier", "here: {{result:src}} end path={{resultPath:src}}");
    verifier["after"] = json!(["src"]);
    let out = run(&dir, &shim, &json!([src, verifier]), &Io::live(), false, &[]).await;

    let prompt = calls(&dir)[1]["args"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .find(|a| a.contains("here:"))
        .expect("the verifier's prompt reached the provider")
        .to_string();
    assert!(prompt.contains(&"x".repeat(4000)), "the first 4000 characters were not inlined");
    assert!(!prompt.contains(&"x".repeat(4001)), "the template was not capped: {} chars", prompt.len());
    assert!(prompt.contains("/results/src.json"), "resultPath must reach the leaf whole: {prompt}");

    let res = result(&dir, "verifier");
    assert_eq!(res["promptTruncations"][0]["depId"], json!("src"));
    assert_eq!(res["promptTruncations"][0]["kept"], json!(4000));
    assert_eq!(res["promptTruncations"][0]["total"], json!(10000));

    let logged = rows(&dir.join("run/run.log"))
        .into_iter()
        .find(|r| r["event"] == "truncate-prompt")
        .expect("no truncate-prompt row in run.log");
    assert_eq!(logged["id"], json!("verifier"));
    assert_eq!(logged["depId"], json!("src"));
    assert!(out.closing_text.contains("inlined 4000 of 10000 chars"), "{}", out.closing_text);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_gets_the_guard_a_correlation_id_and_no_inherited_git_dir() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-env").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": [] }));
    let mut t = leaf(&dir, "alpha", "hello");
    t["leafGuard"] = json!({ "name": "project-a", "command": "guard.sh" });

    let mut io = Io::live();
    io.env.remove("CORRELATION_ID");
    io.env.insert("GIT_DIR".to_string(), "/elsewhere/.git".to_string());
    run(&dir, &shim, &json!([t]), &io, false, &[]).await;

    let env = calls(&dir)[0]["env"].clone();
    assert_eq!(env["guard"], json!("guard.sh"));
    assert_eq!(env["project"], json!("project-a"));
    assert_eq!(env["gitDir"], Value::Null, "an inherited GIT_DIR reached the leaf");
    let corr = env["corr"].as_str().unwrap_or_default();
    assert!(corr.starts_with("swarm:") && corr.ends_with(":alpha"), "correlation id: {corr}");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn json_quoted_as_examples_in_prose_is_not_the_answer() {
    let dir = swarm::temp_dir::swarm_temp_dir("contract-examples").unwrap();
    let said = "answer:Before:\n```json\n[1]\n```\nAfter:\n```json\n[2]\n```\n";
    let shim = write_shim(&dir, &json!({ "alpha": [said] }));
    run(&dir, &shim, &json!([leaf(&dir, "src", "ALPHA")]), &Io::live(), false, &[]).await;
    let row = result(&dir, "src");
    assert_eq!(row["ok"], json!(true));
    assert!(row.get("outputJson").is_none(), "{row}");
    let _ = fs::remove_dir_all(&dir);
}
