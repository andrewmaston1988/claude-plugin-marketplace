use serde_json::json;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

use swarm::results::lock::{
    ENGINE_LOCK_FILE, LockError, MIGRATE_LOCK_FILE, check_migrate_lock, claim_engine,
    format_lock_line, release_engine,
};
use swarm::results::log::{append_run_log, read_heartbeat, write_heartbeat};
use swarm::results::store::{
    init_results_dir, read_result, read_summary, write_manifest_snapshot, write_result,
    write_summary,
};
use swarm::stale_lock::read_engine_lock;

#[test]
fn results_layout_elides_duplicate_output_and_fences_with_engine_lock() {
    let dir = swarm::temp_dir::swarm_temp_dir("results-layout").unwrap();
    let claim = claim_engine(&dir, 15_000, "run").unwrap();

    // stale_lock::read_engine_lock must parse canonical `<iso> <pid> <host>`
    let owner = read_engine_lock(&dir).unwrap();
    assert_eq!(owner.pid, Some(std::process::id()));
    assert!(owner.host.is_some());

    // Second claim while live owner holds lock must refuse with LockError::Held
    let err = claim_engine(&dir, 15_000, "run").unwrap_err();
    assert!(matches!(err, LockError::Held { .. }), "expected Held, got {err:?}");

    init_results_dir(&dir).unwrap();
    assert_eq!(fs::read_to_string(dir.join(".gitignore")).unwrap(), "*\n");

    let row = json!({
        "id": "scan",
        "ok": true,
        "output": "{\"ok\":true}",
        "outputJson": { "ok": true }
    });
    let p = write_result(&dir, "scan", &row).unwrap();
    let raw = fs::read_to_string(&p).unwrap();
    assert!(raw.ends_with('\n'));
    assert!(!raw.contains("\"output\":"), "duplicate output must be elided on disk: {raw}");

    let restored = read_result(&dir, "scan").unwrap();
    assert_eq!(restored["output"], "{\"ok\":true}");

    write_manifest_snapshot(&dir, &json!({ "goal": "test", "tasks": [] })).unwrap();
    write_summary(&dir, &json!({ "tasks": [{ "id": "scan", "state": "ok" }] })).unwrap();
    assert_eq!(read_summary(&dir).unwrap()["tasks"][0]["id"], "scan");

    append_run_log(&dir, &json!({ "event": "run-start", "ts": "2026-12-19T00:00:00.000Z" })).unwrap();
    assert!(fs::read_to_string(dir.join("run.log")).unwrap().contains("\"run-start\""));

    // Displacing engine.lock makes subsequent writes fail with ClaimLost
    fs::write(dir.join(ENGINE_LOCK_FILE), "2026-12-19T00:00:00.000Z 999999 other-host\n").unwrap();
    let lost = write_summary(&dir, &json!({ "tasks": [] })).unwrap_err();
    assert!(matches!(lost, LockError::ClaimLost(_)), "expected ClaimLost, got {lost:?}");

    release_engine(&claim);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stale_dead_lock_is_taken_over_and_migrate_lock_refuses() {
    let dir = swarm::temp_dir::swarm_temp_dir("stale-takeover").unwrap();
    let host = swarm::host::current_host_id();
    // Write a dead PID lock line
    fs::write(
        dir.join(ENGINE_LOCK_FILE),
        format!("{}\n", format_lock_line(999_999, &host, 1_000)),
    )
    .unwrap();
    let claim = claim_engine(&dir, 15_000, "run").unwrap();
    assert_eq!(claim.pid, std::process::id());
    release_engine(&claim);

    // Live .migrate.lock refuses
    let state = dir.join("state");
    fs::create_dir_all(&state).unwrap();
    fs::write(
        state.join(MIGRATE_LOCK_FILE),
        format!("{}\n", format_lock_line(std::process::id(), &host, swarm::clock::now_ms())),
    )
    .unwrap();
    let err = check_migrate_lock(&state).unwrap_err();
    assert!(matches!(err, LockError::MigrateActive(_)));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn concurrent_heartbeat_write_and_read_never_tears_or_eperms() {
    let dir = swarm::temp_dir::swarm_temp_dir("hb-race").unwrap();
    let claim = claim_engine(&dir, 15_000, "run").unwrap();
    write_heartbeat(&dir, claim.pid).unwrap();

    let stop = Arc::new(AtomicBool::new(false));
    let stop_r = Arc::clone(&stop);
    let dir_r = dir.clone();
    let reader = thread::spawn(move || {
        let mut reads = 0usize;
        while !stop_r.load(Ordering::Relaxed) {
            if let Some(hb) = read_heartbeat(&dir_r) {
                assert_eq!(hb.pid, Some(std::process::id()));
                reads += 1;
            }
        }
        reads
    });

    for _ in 0..80 {
        write_heartbeat(&dir, claim.pid).unwrap();
    }
    stop.store(true, Ordering::Relaxed);
    let reads = reader.join().unwrap();
    assert!(reads > 0);
    release_engine(&claim);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_run_clears_an_old_stop_as_it_claims_and_an_ask_does_not() {
    let dir = swarm::temp_dir::swarm_temp_dir("claim-stop").unwrap();
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("stop"), "earlier").unwrap();
    release_engine(&claim_engine(&dir, 15_000, "ask").unwrap());
    assert!(dir.join("stop").exists());
    release_engine(&claim_engine(&dir, 15_000, "run").unwrap());
    assert!(!dir.join("stop").exists());
    let _ = fs::remove_dir_all(&dir);
}
