//! Wave 6 parity tests — Results rendering, closing documents, coverage gaps, dead-engine status,
//! and starting-state engine.lock handling.
//! Ported from `0.4.1:plugins/swarm/tests/{closing-documents,results-coverage,results,status-starting,results-wsl-kept}.test.mjs`.

use serde_json::json;
use std::fs;

use swarm::results::lock::{claim_engine, release_engine};
use swarm::results::render::{format_closing, render_read_run};
use swarm::runlog::read_run_with_quiet;
use swarm::temp_dir::swarm_temp_dir;

#[test]
fn closing_renders_report_missing_pages_error_coverage_gaps_and_failed_variants() {
    let summary = json!({
        "tasks": [
            { "id": "a", "state": "ok", "model": "sonnet", "durationMs": 1200 },
            { "id": "b", "state": "failed:stopped", "model": "sonnet", "durationMs": 500 },
            { "id": "c", "state": "quota", "model": "codex", "durationMs": 100 }
        ],
        "reportMissing": true,
        "pagesError": "disk full",
        "coverageGaps": [
            { "id": "a", "status": "incomplete", "required": 3, "read": 0, "missed": ["a.rs", "b.rs", "c.rs"] },
            { "id": "b", "status": "unparseable", "required": 1, "read": 0, "missed": ["d.rs"] }
        ]
    });
    let out = format_closing(&summary, "/tmp/run-1");
    assert!(
        out.contains("2 failed"),
        "failed:stopped and quota must tally as failed; got:\n{out}"
    );
    assert!(
        out.contains("NOT WRITTEN"),
        "reportMissing: true must render NOT WRITTEN; got:\n{out}"
    );
    assert!(
        out.contains("NOT RENDERED") && out.contains("disk full"),
        "pagesError must render NOT RENDERED with message; got:\n{out}"
    );
    assert!(
        out.contains("engaged with none"),
        "0-of-N coverage gap must render 'engaged with none'; got:\n{out}"
    );
    assert!(
        out.contains("transcript could not be parsed"),
        "unparseable coverage gap must render 'transcript could not be parsed'; got:\n{out}"
    );
}

#[test]
fn render_read_run_shows_engine_dead_interrupted_and_tallies_failed_variants() {
    let tmp = swarm_temp_dir("parity-w6-dead-").unwrap();
    let run_dir = tmp.join("run-dead");
    fs::create_dir_all(&run_dir).unwrap();
    let run_log = [
        json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","pid":999999999,"tasks":[
            {"id":"t1","model":"sonnet","provider":"claude"},
            {"id":"t2","model":"sonnet","provider":"claude"}
        ]}).to_string(),
        json!({"ts":"2026-12-20T00:00:02.000Z","id":"t1","state":"running"}).to_string(),
        json!({"ts":"2026-12-20T00:00:03.000Z","id":"t2","state":"failed:timeout","durationMs":1000}).to_string(),
    ].join("\n") + "\n";
    fs::write(run_dir.join("run.log"), run_log).unwrap();

    // `now` far past heartbeat (aborted_ms populated)
    let now = 1_797_800_000_000_i64;
    let run = read_run_with_quiet(&run_dir, now, 60_000, 15_000).expect("read_run");
    let out = render_read_run(&run, &run_dir, now, 60_000);
    assert!(
        out.contains("engine dead"),
        "dead-engine run must display 'engine dead'; got:\n{out}"
    );
    assert!(
        out.contains("[interrupted]"),
        "running leaf under dead engine must display '[interrupted]'; got:\n{out}"
    );
    assert!(
        out.contains("1 failed"),
        "failed:timeout must tally as failed (not pending); got:\n{out}"
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn status_cli_reports_starting_for_live_engine_lock_without_run_log() {
    let tmp = swarm_temp_dir("parity-w6-status-").unwrap();
    let run_dir = tmp.join("run-starting");
    fs::create_dir_all(&run_dir).unwrap();
    let claim = claim_engine(&run_dir, 15_000, "run").unwrap();

    // No run.log yet, but live engine.lock exists -> render_status_text must report starting
    let text = swarm::cli::status::render_status_text(&run_dir, 60_000, 15_000);
    release_engine(&claim);

    assert!(
        text.contains("starting") && text.contains("check again in a few seconds"),
        "live engine.lock without run.log must report starting + check again; got:\n{text}"
    );

    // Dead same-host engine.lock without run.log -> stale/gone, NOT 'check again'
    fs::write(run_dir.join("engine.lock"), "999999999\n1000\n").unwrap();
    let dead_text = swarm::cli::status::render_status_text(&run_dir, 60_000, 15_000);
    assert!(
        !dead_text.contains("check again"),
        "dead engine.lock must not say check again; got:\n{dead_text}"
    );

    let _ = fs::remove_dir_all(&tmp);
}
