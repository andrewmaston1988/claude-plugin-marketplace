use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

use swarm::git::RepoLookup;
use swarm::governance::GovernanceIo;
use swarm::io::Io;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::scheduler::{RunPlanOptions, run_plan};

fn allow_io() -> GovernanceIo<'static> {
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    GovernanceIo {
        home: PathBuf::from("/tmp/swarm-home"),
        tree_roots: vec![],
        repo_lookup: &LOOKUP,
        retry_delay_ms: 0,
    }
}

#[tokio::test]
async fn scheduler_executes_compute_when_blocked_and_resumes_cleanly() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-int").unwrap();
    let results_dir = dir.join("run");
    let cfg = json!({ "concurrency": 8, "heartbeatSecs": 15 });
    let io = Io::live();
    let gov = allow_io();

    let plan = json!({
        "goal": "Scheduler graph test",
        "concurrency": 4,
        "tasks": [
            { "id": "a", "compute": "1 == 1" },
            { "id": "b", "dependsOn": ["a"], "when": "a.ok", "compute": "2 == 2" },
            { "id": "c", "dependsOn": ["a"], "when": "!a.ok", "compute": "1 == 1" },
            { "id": "agg", "dependsOn": ["a", "b"], "aggregate": true }
        ]
    });

    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let first = run_plan(
        &plan,
        &cfg,
        &RunPlanOptions {
            plugin_root: &dir,
            results_dir: &results_dir,
            dispatch_cwd: &dir,
            force: false,
            redo: &[],
            skip_reclaim: true,
            io: &io,
            governance_io: &gov,
        },
    )
    .await
    .unwrap();
    release_engine(&claim);

    assert!(first.ok);
    assert!(!first.nothing_reexecuted);
    assert_eq!(first.summary["tasks"][0]["state"], "ok");
    assert_eq!(first.summary["tasks"][1]["state"], "ok");
    assert_eq!(first.summary["tasks"][2]["state"], "skipped");
    assert_eq!(first.summary["tasks"][3]["state"], "ok");

    // Second run on the same resultsDir with unchanged tasks reuses prior ok results
    let claim2 = claim_engine(&results_dir, 15_000, "run").unwrap();
    let second = run_plan(
        &plan,
        &cfg,
        &RunPlanOptions {
            plugin_root: &dir,
            results_dir: &results_dir,
            dispatch_cwd: &dir,
            force: false,
            redo: &[],
            skip_reclaim: true,
            io: &io,
            governance_io: &gov,
        },
    )
    .await
    .unwrap();
    release_engine(&claim2);

    assert!(second.ok);
    assert!(second.nothing_reexecuted);
    assert!(second.closing_text.contains("NOTHING RE-EXECUTED"));

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn scheduler_sweeps_blocked_dependents_on_failed_step() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-block").unwrap();
    let results_dir = dir.join("run");
    let cfg = json!({ "concurrency": 8 });
    let io = Io::live();
    let gov = allow_io();

    let plan = json!({
        "goal": "Blocked sweep",
        "tasks": [
            { "id": "bad", "compute": "unknown_fn()" },
            { "id": "after", "dependsOn": ["bad"], "compute": "1 == 1" }
        ]
    });

    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let out = run_plan(
        &plan,
        &cfg,
        &RunPlanOptions {
            plugin_root: &dir,
            results_dir: &results_dir,
            dispatch_cwd: &dir,
            force: false,
            redo: &[],
            skip_reclaim: true,
            io: &io,
            governance_io: &gov,
        },
    )
    .await
    .unwrap();
    release_engine(&claim);

    assert!(!out.ok);
    assert_eq!(out.summary["tasks"][0]["state"], "failed");
    assert_eq!(out.summary["tasks"][1]["state"], "blocked");

    let _ = fs::remove_dir_all(&dir);
}
