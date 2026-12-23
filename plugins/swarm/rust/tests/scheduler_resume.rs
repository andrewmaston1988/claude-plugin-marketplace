//! A relaunched leaf must continue its own session. Every assertion reads the argv the
//! provider process received, so a resume that is chosen but never dispatched fails here.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use swarm::git::RepoLookup;
use swarm::governance::GovernanceIo;
use swarm::io::Io;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::scheduler::{RunPlanOptions, run_plan};

const SHIM: &str = r#"
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const at = (n) => fileURLToPath(new URL(n, import.meta.url));
const args = process.argv.slice(2);
const beta = args.some((a) => a.includes("BETA"));
appendFileSync(at("calls.jsonl"), JSON.stringify({ beta, args }) + "\n");
const nth = readFileSync(at("calls.jsonl"), "utf8").trim().split("\n").filter((l) => JSON.parse(l).beta === beta).length;
const say = (o) => console.log(JSON.stringify(o));
const resumed = args.includes("resume") ? args[args.indexOf("resume") + 1] : null;
say({ type: "thread.started", thread_id: resumed ?? `${beta ? "b" : "a"}-${nth}` });
say({ type: "item.started", item: { id: "c1", type: "command_execution", command: "ls" } });
say({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "worked" } });
const done = () => { say({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }); process.exit(0); };
const fail = (message) => { say({ type: "turn.failed", error: { code: "shim_failure", message } }); process.exitCode = 1; };
const act = JSON.parse(readFileSync(at("script.json"), "utf8"))[beta ? "beta" : "alpha"]?.[nth - 1] ?? "ok";
if (act === "fail") fail("died after a turn");
else if (act === "rate") fail("429 too many requests");
else if (act === "quota") fail("usage limit reached");
else if (act === "hang") setInterval(() => {}, 1000);
else if (act === "wait") setInterval(() => { if (existsSync(at("release"))) done(); }, 50);
else done();
"#;

/// `script` lists what each successive launch of a leaf does; past its end a launch succeeds.
fn write_shim(dir: &Path, script: &Value) -> PathBuf {
    let js = dir.join("shim.mjs");
    fs::write(&js, SHIM).unwrap();
    fs::write(dir.join("script.json"), script.to_string()).unwrap();
    #[cfg(windows)]
    {
        let p = dir.join("shim.cmd");
        fs::write(&p, format!("@ECHO off\r\nnode \"{}\" %*\r\n", js.display())).unwrap();
        p
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("shim.sh");
        fs::write(&p, format!("#!/bin/sh\nexec node \"{}\" \"$@\"\n", js.display())).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }
}

fn rows(path: &Path) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// The session each BETA dispatch asked the provider to resume, in launch order.
fn beta_resumes(dir: &Path) -> Vec<Option<String>> {
    rows(&dir.join("calls.jsonl"))
        .iter()
        .filter(|c| c["beta"] == true)
        .map(|c| {
            let args: Vec<&str> = c["args"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
            args.iter().position(|a| *a == "resume").map(|i| args[i + 1].to_string())
        })
        .collect()
}

async fn run(dir: &Path, shim: &Path, tasks: &Value, io: &Io, force: bool, redo: &[String]) {
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    let gov = GovernanceIo { home: dir.join("home"), tree_roots: vec![], repo_lookup: &LOOKUP, retry_delay_ms: 0 };
    let root = dir.to_string_lossy().replace('\\', "/");
    let cfg = json!({
        "concurrency": 2,
        "valveFreeMemMb": 512,
        "retry": { "backoffMs": 0 },
        "allowedRoots": [root],
        "providers": { "codex": { "enabled": true, "path": shim.to_string_lossy(), "allowedRoots": [root] } }
    });
    let results_dir = dir.join("run");
    let claim = claim_engine(&results_dir, 15_000, "run").unwrap();
    let plan = json!({ "goal": "resume", "concurrency": 2, "tasks": tasks });
    let opts = RunPlanOptions {
        plugin_root: dir,
        results_dir: &results_dir,
        dispatch_cwd: dir,
        force,
        redo,
        skip_reclaim: true,
        io,
        governance_io: &gov,
    };
    run_plan(&plan, &cfg, &opts).await.unwrap();
    release_engine(&claim);
}

fn leaf(dir: &Path, id: &str, prompt: &str) -> Value {
    json!({ "id": id, "cwd": dir.to_string_lossy().replace('\\', "/"), "prompt": prompt, "provider": "codex", "model": "gpt-6-luna" })
}

fn sid(s: &str) -> Option<String> {
    Some(s.to_string())
}

#[tokio::test]
async fn leaf_stopped_by_the_memory_valve_resumes_the_session_this_run_minted() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-valve-resume").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["wait"], "beta": ["fail", "hang"] }));
    let free = Arc::new(AtomicU64::new(100_000));
    let mut io = Io::live();
    io.free_mem_mb_override = Some(Arc::clone(&free));
    run(&dir, &shim, &json!([leaf(&dir, "beta", "BETA")]), &io, false, &[]).await;

    // Drop memory only once the forced launch's session is on record; free it once the valve fires.
    let log = dir.join("run").join("run.log");
    let release = dir.join("release");
    let watcher = tokio::spawn(async move {
        let deadline = Instant::now() + Duration::from_secs(30);
        let seen = |key: &str, val: &str| rows(&log).iter().any(|r| r[key] == val);
        while !seen("sessionId", "b-2") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        free.store(100, Ordering::Relaxed);
        while !seen("event", "memory-valve") && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        free.store(100_000, Ordering::Relaxed);
        fs::write(release, "").unwrap();
    });
    let tasks = json!([leaf(&dir, "alpha", "ALPHA"), leaf(&dir, "beta", "BETA")]);
    run(&dir, &shim, &tasks, &io, true, &[]).await;
    watcher.await.unwrap();

    assert_eq!(beta_resumes(&dir), [None, None, sid("b-2")]);
    let log = rows(&dir.join("run").join("run.log"));
    for event in ["session", "activity", "tokens"] {
        assert!(log.iter().any(|r| r["event"] == event && r["id"] == "beta"), "no {event} row for beta");
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn rerun_resumes_a_failed_leaf_and_force_starts_it_cold() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-rerun-resume").unwrap();
    let shim = write_shim(&dir, &json!({ "beta": ["fail", "fail"] }));
    let io = Io::live();
    let tasks = json!([leaf(&dir, "beta", "BETA")]);
    for force in [false, true, false] {
        run(&dir, &shim, &tasks, &io, force, &[]).await;
    }
    assert_eq!(beta_resumes(&dir), [None, None, sid("b-2")]);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_dependent_blocked_during_a_redo_does_not_get_its_old_session_back() {
    let dir = swarm::temp_dir::swarm_temp_dir("sched-redo-blocked").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "fail"], "beta": ["fail"] }));
    let io = Io::live();
    let mut beta = leaf(&dir, "beta", "BETA");
    beta["after"] = json!(["alpha"]);
    let tasks = json!([leaf(&dir, "alpha", "ALPHA"), beta]);
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    run(&dir, &shim, &tasks, &io, false, &["alpha".to_string()]).await;
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert_eq!(beta_resumes(&dir), [None, None]);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn rate_limit_retry_and_same_provider_fallback_continue_the_session() {
    for act in ["rate", "quota"] {
        let dir = swarm::temp_dir::swarm_temp_dir("sched-retry-resume").unwrap();
        let shim = write_shim(&dir, &json!({ "beta": [act] }));
        let mut beta = leaf(&dir, "beta", "BETA");
        beta["fallbackModel"] = json!("gpt-6-sol");
        run(&dir, &shim, &json!([beta]), &Io::live(), false, &[]).await;
        assert_eq!(beta_resumes(&dir), [None, sid("b-1")], "after {act}");
        let _ = fs::remove_dir_all(&dir);
    }
}
