//! Behaviour of the run loop itself: what a skipped step hands on, which members of a
//! shared tree are checked, and how a run stops.
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, run, write_shim};

fn task_row<'a>(summary: &'a Value, id: &str) -> &'a Value {
    summary["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap_or_else(|| panic!("no summary row for {id}"))
}

fn dispatched_text(dir: &Path) -> String {
    calls(dir)
        .iter()
        .flat_map(|c| c["args"].as_array().cloned().unwrap_or_default())
        .filter_map(|a| a.as_str().map(str::to_string))
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn a_finished_leaf_below_a_still_skipped_step_is_not_started_again() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-skip-reuse").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let mut last = leaf(&dir, "last", "ALPHA");
    last["after"] = json!(["extra"]);
    let tasks = json!([
        { "id": "list", "compute": "true" },
        {
            "id": "extra",
            "after": ["list"],
            "when": { "from": "list", "expr": "value == false" },
            "compute": "true"
        },
        last,
    ]);
    let io = Io::live();
    let first = run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert!(first.ok);
    assert_eq!(calls(&dir).len(), 1);

    let second = run(&dir, &shim, &tasks, &io, false, &[]).await;

    assert!(second.ok);
    assert_eq!(
        calls(&dir).len(),
        1,
        "a finished leaf below a still-skipped step must not start again"
    );
    assert!(second.nothing_reexecuted);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_when_that_turns_true_resumes_its_leaf_with_the_new_output() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-when-true").unwrap();
    let shim = write_shim(&dir, &json!({ "beta": ["fail"] }));
    let mut last = leaf(&dir, "last", "BETA OUT={{result:gated}}");
    last["after"] = json!(["gated"]);
    let tasks = json!([
        { "id": "gate", "compute": "false" },
        {
            "id": "gated",
            "after": ["gate"],
            "when": { "from": "gate", "expr": "value == true" },
            "compute": "\"YES\""
        },
        last,
    ]);
    let io = Io::live();
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert_eq!(codex_shim::beta_resumes(&dir), [None]);

    // Its input is still reused, but the value the `when` reads has changed since last run.
    let gate_path = dir.join("run").join("results").join("gate.json");
    let mut gate: Value = serde_json::from_str(&fs::read_to_string(&gate_path).unwrap()).unwrap();
    gate["outputJson"] = json!(true);
    fs::write(&gate_path, gate.to_string()).unwrap();

    run(&dir, &shim, &tasks, &io, false, &[]).await;

    assert_eq!(codex_shim::beta_resumes(&dir), [None, codex_shim::sid("b-1")]);
    let sent = dispatched_text(&dir);
    assert!(sent.contains("OUT=YES"), "the resumed leaf must see the new output: {sent}");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_output_dir_exists_before_the_leaf_starts() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-output-dir").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let out_dir = dir.join("out").join("deep");
    let mut t = leaf(&dir, "alpha", "ALPHA");
    t["cwd"] = json!(out_dir.to_string_lossy().replace('\\', "/"));
    t["outputDir"] = json!(out_dir.to_string_lossy().replace('\\', "/"));
    let out = run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    assert!(out.ok, "the leaf must run with its outputDir as its cwd");
    assert!(out_dir.is_dir());
    assert_eq!(calls(&dir).len(), 1, "the leaf started, so the directory existed when it did");
    assert!(calls(&dir)[0]["cwd"].as_str().unwrap().ends_with("out/deep"));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_skipped_step_reads_as_nothing() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-skip-value").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let mut shown = leaf(&dir, "shown", "A{{result:gated}}B");
    shown["after"] = json!(["gated"]);
    let tasks = json!([
        { "id": "gate", "compute": "true" },
        {
            "id": "gated",
            "after": ["gate"],
            "when": { "from": "gate", "expr": "value == false" },
            "compute": "1 + 1"
        },
        { "id": "seen", "after": ["gated"], "compute": "deps.gated == null" },
        shown,
    ]);
    let out = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;

    assert!(out.ok);
    let gated = task_row(&out.summary, "gated");
    assert_eq!(gated["state"], "skipped");
    assert_eq!(gated["output"], "", "a skipped step must inline nothing");
    assert!(gated["outputJson"].is_null(), "an expression over a skipped step must see null");
    assert_eq!(task_row(&out.summary, "seen")["outputJson"], json!(true));
    let sent = dispatched_text(&dir);
    assert!(sent.contains("AB"), "the skipped result must reach the model empty: {sent}");
    assert!(!sent.contains("skipped (when=false)"), "the skip marker must not reach the model");
    let _ = fs::remove_dir_all(&dir);
}
