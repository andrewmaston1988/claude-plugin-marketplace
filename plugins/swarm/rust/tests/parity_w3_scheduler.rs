//! Wave 3 parity tests — Scheduler, Engine, Leaf & Run Lifecycle.
//! Ported from `0.4.1:plugins/swarm/tests/{scheduler-overview,scheduler-deterministic,scheduler-returns,scheduler-model-stamp,scheduler-liveness,leaf-ids,runner-of}.test.mjs`.

use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};

use swarm::git::RepoLookup;
use swarm::governance::GovernanceIo;
use swarm::io::Io;
use swarm::leaf_ids::parse_clone_id;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::runner::runner_of;
use swarm::scheduler::reask::write_schema_file;
use swarm::scheduler::run_task::TaskRunResult;
use swarm::scheduler::{RunPlanOptions, run_plan};
use swarm::temp_dir::swarm_temp_dir;

#[test]
fn leaf_ids_and_runner_of_parity() {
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

#[test]
fn write_schema_file_omits_file_when_strict_schema_is_unexpressible() {
    let tmp = swarm_temp_dir("parity-w3-schema-").unwrap();
    // Non-object root schema cannot be expressed as OpenAI strict schema -> must not write file
    let non_obj = json!({ "type": "array", "items": { "type": "string" } });
    let res = write_schema_file(&tmp, "arr_task", &non_obj);
    assert!(
        res.is_err() || !tmp.join("arr_task.schema.json").exists(),
        "unexpressible non-object root schema must not write .schema.json"
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn claude_result_stamps_real_model_as_model_and_manifest_as_model_alias() {
    let res = TaskRunResult {
        ok: true,
        output: "hi".to_string(),
        provider: Some("claude".to_string()),
        model: Some("sonnet".to_string()),
        real_model: Some("claude-sonnet-4-5-20250929".to_string()),
        runner: Some("claude".to_string()),
        ..TaskRunResult::default()
    };
    let row = res.to_json("t1", "ok");
    assert_eq!(
        row["model"],
        json!("claude-sonnet-4-5-20250929"),
        "Claude result must stamp realModel as model"
    );
    assert_eq!(
        row["modelAlias"],
        json!("sonnet"),
        "Claude result must stamp manifest model as modelAlias"
    );

    // Non-Claude (ollama) keeps manifest model verbatim even if claude-prefixed
    let ol = TaskRunResult {
        ok: true,
        output: "hi".to_string(),
        provider: Some("ollama".to_string()),
        model: Some("qwen3:cloud".to_string()),
        real_model: Some("claude-fake".to_string()),
        runner: Some("claude".to_string()),
        ..TaskRunResult::default()
    };
    let ol_row = ol.to_json("t2", "ok");
    assert_eq!(ol_row["model"], json!("qwen3:cloud"));
    assert!(ol_row.get("modelAlias").is_none());
}

#[tokio::test]
async fn when_false_writes_no_result_file_and_run_start_uses_session_launcher() {
    let tmp = swarm_temp_dir("parity-w3-when-").unwrap();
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

    // 1. when=false skipped task must NOT write a results/gated.json file
    assert!(
        !results_dir.join("results/gated.json").exists(),
        "when=false skipped task must write NO result file so when re-evaluates on resume"
    );

    // 2. run-start must NOT hardcode launcher="rust"
    let run_log = fs::read_to_string(results_dir.join("run.log")).unwrap();
    let first: serde_json::Value = serde_json::from_str(run_log.lines().next().unwrap()).unwrap();
    assert_ne!(
        first.get("launcher").and_then(|v| v.as_str()),
        Some("rust"),
        "run-start must not hardcode launcher='rust'"
    );

    let _ = fs::remove_dir_all(&tmp);
}
