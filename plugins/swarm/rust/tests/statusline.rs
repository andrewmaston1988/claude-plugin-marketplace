mod common;

use common::{Install, run};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

fn seed_live_run(
    state: &Path,
    root: &str,
    project: &str,
    name: &str,
    launcher: Option<&str>,
    now_ms: i64,
    quiet_offset_ms: i64,
) {
    let rel = format!("{root}/{project}/{name}");
    let started_iso = "2026-12-17T10:00:00.000Z";
    let ev_ts_ms = now_ms - quiet_offset_ms;
    let ev_iso = chrono::DateTime::from_timestamp_millis(ev_ts_ms)
        .unwrap()
        .to_rfc3339();
    let start_ev = match launcher {
        Some(l) => json!({
            "event": "run-start",
            "ts": started_iso,
            "launcher": l,
            "tasks": [
                { "id": "a", "model": "minimax-m3:cloud", "provider": "ollama" },
                { "id": "b", "model": "gpt-6-luna", "provider": "codex" }
            ]
        }),
        None => json!({
            "event": "run-start",
            "ts": started_iso,
            "tasks": [
                { "id": "a", "model": "minimax-m3:cloud", "provider": "ollama" },
                { "id": "b", "model": "gpt-6-luna", "provider": "codex" }
            ]
        }),
    };
    let lines = [
        start_ev.to_string(),
        json!({ "id": "a", "state": "ok", "ts": started_iso, "tokens": { "input": 1000, "output": 500, "cacheCreation": 0, "cacheRead": 5000 } }).to_string(),
        json!({ "id": "b", "state": "running", "ts": ev_iso, "tokens": { "input": 800, "output": 200, "cacheCreation": 0, "cacheRead": 2000 } }).to_string(),
        "{torn tail".to_string(),
    ];
    Install::write_file(state, &format!("{rel}/run.log"), &format!("{}\n", lines.join("\n")));
    Install::write_file(state, &format!("{rel}/heartbeat"), &now_ms.to_string());
}

#[test]
fn statusline_render_discovers_output_and_legacy_runs_without_node() {
    let install = Install::new();
    let state = install.0.join("state");
    fs::create_dir_all(&state).unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;

    // Empty home prints a bare newline and exits 0.
    let mut empty_cmd = install.launcher();
    empty_cmd
        .arg("--plugin-root")
        .arg(plugin_root)
        .args(["statusline", "render", "--state-dir"])
        .arg(&state);
    let empty_out = run(empty_cmd, b"{}");
    assert!(empty_out.status.success());
    assert_eq!(String::from_utf8(empty_out.stdout).unwrap(), "\n");

    // Seed one active run in output/ (no runs/ dir) and one in legacy runs/ for another session.
    seed_live_run(&state, "output", "C--code-proj", "scenario-alpha-1", Some("sess-1"), now_ms, 10_000);
    seed_live_run(&state, "runs", "C--code-other", "beta", Some("sess-2"), now_ms, 10_000);

    let mut cmd = install.launcher();
    cmd.arg("--plugin-root")
        .arg(plugin_root)
        .env("SWARM_STATUSLINE_NOW_MS", now_ms.to_string())
        .args(["statusline", "render", "--state-dir"])
        .arg(&state);
    let out = run(cmd, json!({ "session_id": "sess-1" }).to_string().as_bytes());
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.contains("swarm") && text.contains("alpha") && text.contains("1/2") && text.contains("gpt-6-luna") && text.contains("2.5k"), "{text}");
    assert!(!text.contains("beta"), "other session's run must be filtered out: {text}");

    // Quiet > 5m shows yellow warning.
    let state_q = install.0.join("state-q");
    fs::create_dir_all(&state_q).unwrap();
    seed_live_run(&state_q, "output", "C--code-proj", "gamma", Some("sess-1"), now_ms, 7 * 60 * 1000);
    let mut q_cmd = install.launcher();
    q_cmd
        .arg("--plugin-root")
        .arg(plugin_root)
        .env("SWARM_STATUSLINE_NOW_MS", now_ms.to_string())
        .args(["statusline", "render", "--state-dir"])
        .arg(&state_q);
    let q_out = run(q_cmd, json!({ "session_id": "sess-1" }).to_string().as_bytes());
    let q_text = String::from_utf8(q_out.stdout).unwrap();
    assert!(q_text.contains("⚠ gamma b quiet 7m"), "{q_text}");
}

#[test]
fn statusline_install_copies_binary_and_prints_settings_snippet() {
    let install = Install::new();
    let state = install.0.join("state");
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();

    let mut cmd = install.launcher();
    cmd.arg("--plugin-root")
        .arg(plugin_root)
        .arg("--state-dir")
        .arg(&state)
        .args(["statusline", "install"]);
    let out = run(cmd, b"");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8(out.stdout).unwrap();
    let shim = state.join(if cfg!(windows) { "statusline.exe" } else { "statusline" });
    assert!(shim.exists(), "copied statusline binary must exist");

    let json_start = stdout.find('{').expect("settings.json snippet");
    let parsed: Value = serde_json::from_str(&stdout[json_start..]).unwrap();
    assert_eq!(parsed["statusLine"]["type"], "command");
    assert_eq!(parsed["statusLine"]["refreshInterval"], 5);
    let command_str = parsed["statusLine"]["command"].as_str().unwrap();
    assert!(command_str.contains("statusline render --state-dir"), "{command_str}");
}
