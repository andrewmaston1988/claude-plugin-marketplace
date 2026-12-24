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

#[tokio::test]
async fn scheduler_memory_valve_cancels_and_requeues_newest_leaf() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-valve").unwrap();
    let results_dir = dir.join("run");
    // Injected low free memory (100 MB) below valveFreeMemMb (512 MB) triggers active-leaf valve
    // when >1 leaf is running. We seat two leaves that sleep briefly via a real shell command or
    // fail-fast dispatch, and verify the memory-valve event is logged and memParks >= 1.
    let mut io = Io::live();
    io.free_mem_mb_override = Some(std::sync::Arc::new(std::sync::atomic::AtomicU64::new(4_000)));
    let gov = allow_io();

    // Create a cross-platform shim script that sleeps 600ms then emits a valid Codex JSONL terminal event.
    let js_script = dir.join("slow_leaf.mjs");
    fs::write(
        &js_script,
        "setTimeout(() => {\n\
         console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th1' }));\n\
         console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));\n\
         console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));\n\
         }, 2500);\n",
    )
    .unwrap();
    #[cfg(windows)]
    let shim_path = {
        let p = dir.join("slow_leaf.cmd");
        fs::write(&p, format!("@ECHO off\r\nnode \"{}\" %*\r\n", js_script.display())).unwrap();
        p
    };
    #[cfg(unix)]
    let shim_path = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("slow_leaf.sh");
        fs::write(&p, format!("#!/bin/sh\nexec node \"{}\"\n", js_script.display())).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    let dir_str = dir.to_string_lossy().replace('\\', "/");
    let cfg = json!({
        "concurrency": 2,
        "valveFreeMemMb": 512,
        "allowedRoots": [dir_str],
        "providers": {
            "codex": { "enabled": true, "path": shim_path.to_string_lossy(), "allowedRoots": [dir_str] }
        }
    });
    let plan = json!({
        "goal": "Memory valve test",
        "concurrency": 2,
        "tasks": [
            { "id": "leaf-a", "cwd": dir_str, "prompt": "first", "provider": "codex", "model": "gpt-6-luna" },
            { "id": "leaf-b", "cwd": dir_str, "prompt": "second", "provider": "codex", "model": "gpt-6-luna" }
        ]
    });

    // Both leaves start with memory to spare, then the machine runs short.
    let free = io.free_mem_mb_override.clone().unwrap();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1_000));
        free.store(100, std::sync::atomic::Ordering::Relaxed);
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

    let log_text = fs::read_to_string(results_dir.join("run.log")).unwrap_or_default();
    assert!(
        out.summary["memParks"].as_u64().unwrap_or(0) >= 1,
        "expected memParks >= 1 under valve pressure, got summary: {}",
        out.summary
    );
    assert!(
        log_text.contains("\"event\":\"memory-valve\"") || log_text.contains("\"event\": \"memory-valve\""),
        "expected memory-valve event in run.log:\n{log_text}"
    );
    assert!(
        !results_dir.join("results").join("leaf-b.json").exists()
            || fs::read_to_string(results_dir.join("results").join("leaf-b.json"))
                .unwrap_or_default()
                .contains("\"ok\": true")
            || fs::read_to_string(results_dir.join("results").join("leaf-b.json"))
                .unwrap_or_default()
                .contains("\"ok\":true"),
        "requeued leaf must not be left with stale failed disk state"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn run_task_preserves_stderr_rate_limit_when_descendant_holds_pipe_past_drain() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-drain-stderr").unwrap();
    let results_dir = dir.join("run");
    fs::create_dir_all(&results_dir).unwrap();
    let js_script = dir.join("rate_limit_leak.mjs");
    fs::write(
        &js_script,
        "import { spawn } from 'node:child_process';\n\
         process.stderr.write('HTTP 429 too many requests: rate limit exceeded\\n');\n\
         const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { detached: true, stdio: ['ignore', 'ignore', 'inherit'] });\n\
         child.unref();\n\
         process.exit(1);\n",
    )
    .unwrap();
    #[cfg(windows)]
    let shim_path = {
        let p = dir.join("rate_limit_leak.cmd");
        fs::write(&p, format!("@ECHO off\r\nnode \"{}\" %*\r\n", js_script.display())).unwrap();
        p
    };
    #[cfg(unix)]
    let shim_path = {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("rate_limit_leak.sh");
        fs::write(&p, format!("#!/bin/sh\nexec node \"{}\"\n", js_script.display())).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    };
    let dir_str = dir.to_string_lossy().replace('\\', "/");
    let cfg = json!({
        "allowedRoots": [dir_str],
        "providers": {
            "codex": { "enabled": true, "path": shim_path.to_string_lossy(), "allowedRoots": [dir_str] }
        }
    });
    let task = json!({
        "id": "rl",
        "cwd": dir_str,
        "prompt": "hi",
        "provider": "codex",
        "model": "gpt-6-luna"
    });
    let mut io = Io::live();
    io.exit_drain_ms = 250;
    let gov = allow_io();

    let res = swarm::scheduler::run_task::run_task(
        &task,
        "hi",
        &cfg,
        &io,
        &dir,
        &results_dir,
        &gov,
        None,
    )
    .await;

    assert!(!res.ok);
    assert!(res.rate_limited, "expected rate_limited=true even when drain aborts stderr reader, got: {res:?}");
    assert_eq!(res.error_code.as_deref(), Some("rate-limited"));

    let _ = fs::remove_dir_all(&dir);
}
