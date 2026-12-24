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
