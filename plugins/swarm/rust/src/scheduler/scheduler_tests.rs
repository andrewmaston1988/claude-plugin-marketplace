use super::*;
use crate::git::RepoLookup;
use crate::governance::GovernanceIo;
use crate::io::Io;
use crate::leaf_ids::parse_clone_id;
use crate::results::lock::{claim_engine, release_engine};
use crate::runner::runner_of;
use crate::temp_dir::swarm_temp_dir;
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

#[test]
fn leaf_ids_and_runner_of_dispatch() {
    assert_eq!(parse_clone_id("fix[12]"), Some(("fix", 12)));
    assert_eq!(parse_clone_id("fix[1]tail"), None);
    assert_eq!(parse_clone_id("fix[x]"), None);
    assert_eq!(parse_clone_id("plain"), None);

    let cfg = json!({
        "providers": {
            "claude": { "enabled": true },
            "ollama": { "enabled": true, "mode": "env" },
            "codex": { "enabled": true }
        }
    });
    assert_eq!(runner_of(&json!({"provider": "claude"}), &cfg), "claude");
    assert_eq!(runner_of(&json!({"provider": "ollama"}), &cfg), "claude");
    assert_eq!(runner_of(&json!({"provider": "codex"}), &cfg), "codex");
    assert_eq!(runner_of(&json!({}), &cfg), "unknown");
}

#[tokio::test]
async fn when_false_writes_no_result_file_and_run_start_uses_session_launcher() {
    let tmp = swarm_temp_dir("sched-when-").unwrap();
    let results_dir = tmp.join("run-1");
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let plan = json!({
        "resultsDir": results_dir.to_string_lossy(),
        "cwd": tmp.to_string_lossy(),
        "concurrency": 2,
        "tasks": [
            { "id": "gate", "compute": "false" },
            {
                "id": "gated",
                "after": ["gate"],
                "when": { "from": "gate", "expr": "value == true" },
                "compute": "1 + 1"
            }
        ]
    });
    let cfg = json!({ "allowedRoots": [tmp.to_string_lossy()], "providers": {} });
    let io = Io::live();
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    let gov = GovernanceIo {
        home: PathBuf::from(&tmp),
        tree_roots: vec![],
        repo_lookup: &LOOKUP,
        retry_delay_ms: 0,
    };
    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let opts = RunPlanOptions {
        plugin_root,
        results_dir: &results_dir,
        dispatch_cwd: &tmp,
        force: false,
        redo: &[],
        skip_reclaim: true,
        io: &io,
        governance_io: &gov,
    };
    let summary = run_plan(&plan, &cfg, &opts).await.unwrap();
    release_engine(&claim);
    assert!(summary.ok);

    assert!(
        !results_dir.join("results/gated.json").exists(),
        "when=false skipped task must write NO result file so when re-evaluates on resume"
    );

    let run_log = fs::read_to_string(results_dir.join("run.log")).unwrap();
    let first: serde_json::Value = serde_json::from_str(run_log.lines().next().unwrap()).unwrap();
    assert_ne!(
        first.get("launcher").and_then(|v| v.as_str()),
        Some("rust"),
        "run-start must not hardcode launcher='rust'"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn scheduler_runs_compute_chain_in_dependency_order() {
    let tmp = swarm_temp_dir("sched-chain-").unwrap();
    let results_dir = tmp.join("run-chain");
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let plan = json!({
        "resultsDir": results_dir.to_string_lossy(),
        "cwd": tmp.to_string_lossy(),
        "concurrency": 2,
        "tasks": [
            { "id": "step1", "compute": "1 == 1" },
            { "id": "step2", "after": ["step1"], "compute": "deps.step1 && true" }
        ]
    });
    let cfg = json!({ "allowedRoots": [tmp.to_string_lossy()], "providers": {} });
    let io = Io::live();
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    let gov = GovernanceIo {
        home: PathBuf::from(&tmp),
        tree_roots: vec![],
        repo_lookup: &LOOKUP,
        retry_delay_ms: 0,
    };
    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let opts = RunPlanOptions {
        plugin_root,
        results_dir: &results_dir,
        dispatch_cwd: &tmp,
        force: false,
        redo: &[],
        skip_reclaim: true,
        io: &io,
        governance_io: &gov,
    };
    let summary = run_plan(&plan, &cfg, &opts).await.unwrap();
    release_engine(&claim);
    assert!(summary.ok);
    let r2: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(results_dir.join("results/step2.json")).unwrap()).unwrap();
    assert_eq!(r2["outputJson"], json!(true));
    let _ = fs::remove_dir_all(&tmp);
}
