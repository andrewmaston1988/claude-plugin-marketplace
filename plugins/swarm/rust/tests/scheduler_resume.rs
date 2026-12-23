//! A relaunched leaf must continue its own session. Every assertion reads the argv the
//! provider process received, so a resume that is chosen but never dispatched fails here.
use serde_json::json;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{beta_resumes, leaf, rows, run, sid, write_shim};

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
