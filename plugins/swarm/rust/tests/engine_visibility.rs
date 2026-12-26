//! What a run shows while it works: an ask's live row, the roster the engine paints,
//! and the confirm line the WSL service hands back.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use swarm::ask::{AskOptions, ask_leaf};
use swarm::clock;
use swarm::io::Io;
use swarm::results::render::RosterPrinter;
use swarm::results::store::write_summary;
use swarm::runlog::{read_run_log, run_liveness_at};

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{binary_run, leaf, merged_config, no_repo_gov, run, write_shim};

fn write_log(dir: &Path, lines: &[Value]) {
    let body: Vec<String> = lines.iter().map(Value::to_string).collect();
    fs::write(dir.join("run.log"), body.join("\n") + "\n").unwrap();
}

fn ts(sec: u32) -> String {
    format!("2026-12-20T00:00:{sec:02}.000Z")
}

fn row(log: &[Value], id: &str, state: &str) -> Value {
    json!({ "ts": ts(log.len() as u32), "id": id, "state": state })
}

/// The ask's `run-start` row keeps the roster, states, tokens and start time: only the
/// asked leaf goes running, and every other row reads exactly as it did.
#[test]
fn an_ask_run_start_keeps_the_roster_states_tokens_and_start_time() {
    let dir = swarm::temp_dir::swarm_temp_dir("vis-ask-reader-").unwrap();
    let started = ts(0);
    let before = vec![
        json!({ "ts": started, "event": "run-start", "pid": 11,
                "tasks": [{ "id": "a", "model": "m" }, { "id": "b", "model": "m" }] }),
        json!({ "ts": ts(1), "id": "a", "state": "ok", "durationMs": 100,
                "tokens": { "input": 10, "output": 5, "cacheCreation": 1, "cacheRead": 2 } }),
        json!({ "ts": ts(2), "id": "b", "state": "ok", "durationMs": 200,
                "tokens": { "input": 20, "output": 7, "cacheCreation": 2, "cacheRead": 3 } }),
    ];
    write_log(&dir, &before);
    let now = clock::now_ms();
    let plain = read_run_log(&fs::read_to_string(dir.join("run.log")).unwrap(), now);
    let b_tokens = plain
        .tasks
        .iter()
        .find(|t| t.id == "b")
        .and_then(|t| t.tokens);
    assert!(b_tokens.is_some());

    let mut with_ask = before.clone();
    with_ask.push(
        json!({ "ts": ts(3), "event": "run-start", "pid": 4242, "launcher": "rust", "ask": "a" }),
    );
    with_ask.push(row(&with_ask, "a", "running"));
    write_log(&dir, &with_ask);
    let mid = read_run_log(&fs::read_to_string(dir.join("run.log")).unwrap(), now);
    assert_eq!(
        mid.started_ms, plain.started_ms,
        "the ask does not restart the run"
    );
    assert_eq!(
        mid.engine_pid,
        Some(4242),
        "only the process id is replaced"
    );
    let a = mid.tasks.iter().find(|t| t.id == "a").unwrap();
    assert_eq!(a.state, swarm::task_state::TaskState::Running, "the asked leaf is running");
    let b = mid.tasks.iter().find(|t| t.id == "b").unwrap();
    assert_eq!(b.state, swarm::task_state::TaskState::Ok, "another leaf keeps its state");
    assert_eq!(b.tokens, b_tokens, "another leaf keeps its tokens");

    let mut after = with_ask.clone();
    after.push(json!({ "ts": ts(4), "id": "a", "state": "ok", "durationMs": 150,
                       "tokens": { "input": 15, "output": 8, "cacheCreation": 1, "cacheRead": 2 } }));
    write_log(&dir, &after);
    let done = read_run_log(&fs::read_to_string(dir.join("run.log")).unwrap(), now);
    let a = done.tasks.iter().find(|t| t.id == "a").unwrap();
    assert_eq!(a.state, swarm::task_state::TaskState::Ok, "the asked leaf gets its old state back");
    assert_eq!(
        a.tokens.map(|t| t.total()),
        Some(26),
        "with the ask's tokens added"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// A finished run asked later stays live only while the ask's heartbeat is fresh; once it
/// ages the run reads as finished again, never as an engine that died.
#[test]
fn a_finished_run_reads_finished_once_an_ask_heartbeat_ages() {
    let dir = swarm::temp_dir::swarm_temp_dir("vis-ask-live-").unwrap();
    write_summary(&dir, &json!({ "finished": ts(5), "tasks": [] })).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(20));
    write_log(
        &dir,
        &[
            json!({ "ts": ts(0), "event": "run-start", "pid": 11, "tasks": [{ "id": "a", "model": "m" }] }),
            json!({ "ts": ts(1), "id": "a", "state": "ok" }),
            json!({ "ts": ts(6), "event": "run-start", "pid": 4242, "launcher": "rust", "ask": "a" }),
            json!({ "ts": ts(7), "id": "a", "state": "running" }),
        ],
    );
    fs::write(dir.join("heartbeat"), format!("{} 4242\n", ts(7))).unwrap();

    let hb = 15_000;
    let live = run_liveness_at(&dir, clock::now_ms(), hb);
    assert!(
        live.finished_ms.is_none() && live.aborted_ms.is_none(),
        "fresh ask heartbeat is live"
    );

    let aged = run_liveness_at(&dir, clock::now_ms() + hb * 10, hb);
    assert!(
        aged.finished_ms.is_some(),
        "an aged ask falls back to the run's finish"
    );
    assert!(
        aged.aborted_ms.is_none(),
        "an asked finished run is not a dead engine"
    );
    let shown = |now| {
        swarm::runlog::read_run_with_quiet(&dir, now, 60_000, hb).unwrap().tasks[0].state.clone()
    };
    assert_eq!(shown(clock::now_ms()), swarm::task_state::TaskState::Running);
    assert_eq!(shown(clock::now_ms() + hb * 10), swarm::task_state::TaskState::Ok, "a killed ask does not leave its leaf running");

    let log = fs::read_to_string(dir.join("run.log")).unwrap();
    let again = [
        json!({ "ts": ts(8), "event": "run-start", "pid": 4243, "launcher": "rust", "ask": "a" }),
        json!({ "ts": ts(9), "id": "a", "state": "running" }),
    ];
    fs::write(dir.join("run.log"), format!("{log}{}\n{}\n", again[0], again[1])).unwrap();
    assert_eq!(shown(clock::now_ms() + hb * 10), swarm::task_state::TaskState::Ok, "nor does a second killed ask");

    let ended = json!({ "ts": ts(10), "event": "run-end", "ask": "a", "ok": true });
    fs::write(dir.join("run.log"), format!("{log}{ended}\n")).unwrap();
    let live = run_liveness_at(&dir, clock::now_ms(), hb);
    assert!(live.finished_ms.is_some(), "an ask that ended is over while its last heartbeat is fresh");
    let _ = fs::remove_dir_all(&dir);
}

/// The run paints the roster `status` prints while a leaf is still working, once per loop
/// pass however many rows changed, and again on a heartbeat.
#[test]
fn a_run_paints_the_roster_while_a_leaf_works() {
    let dir = swarm::temp_dir::swarm_temp_dir("vis-roster-").unwrap();
    let log = vec![
        json!({ "ts": ts(0), "event": "run-start", "pid": 11,
                "tasks": [{ "id": "a", "model": "m" }, { "id": "b", "model": "m" }] }),
        json!({ "ts": ts(1), "id": "a", "state": "running" }),
    ];
    write_log(&dir, &log);
    fs::write(dir.join("heartbeat"), format!("{} 11\n", ts(1))).unwrap();
    let now = clock::now_ms();
    let states = |s: swarm::task_state::TaskState| {
        ["a", "b"].map(|id| (id.to_string(), s.clone())).into_iter().collect::<std::collections::HashMap<_, _>>()
    };
    let (working, settled) = (
        states(swarm::task_state::TaskState::Running),
        states(swarm::task_state::TaskState::Ok),
    );
    let mut printer = RosterPrinter::new();
    let first = printer
        .paint(&dir, &working, now, 60_000, 15_000)
        .expect("the first pass paints");
    assert!(first.contains("swarm · "), "got:\n{first}");
    assert!(
        first.contains("a") && first.contains("running"),
        "got:\n{first}"
    );
    assert!(
        !first.contains("finished"),
        "the run has not ended:\n{first}"
    );

    assert!(
        printer.paint(&dir, &working, now + 1_000, 60_000, 15_000).is_none(),
        "an unchanged log inside the heartbeat window paints nothing"
    );

    // Two rows change before the next pass: one paint shows both, the next shows nothing.
    let mut changed = log.clone();
    changed.push(json!({ "ts": ts(2), "id": "b", "state": "running" }));
    changed.push(json!({ "ts": ts(3), "id": "a", "state": "ok", "durationMs": 500 }));
    changed.push(json!({ "ts": ts(4), "id": "b", "state": "ok", "durationMs": 700 }));
    write_log(&dir, &changed);
    let after = printer
        .paint(&dir, &settled, now + 2_000, 60_000, 15_000)
        .expect("a state change paints");
    assert!(after.contains("2 ok"), "both leaves settled:\n{after}");
    assert!(printer.paint(&dir, &settled, now + 3_000, 60_000, 15_000).is_none());

    let beat = printer
        .paint(&dir, &settled, now + 20_000, 60_000, 15_000)
        .expect("a heartbeat paints again");
    assert!(beat.contains("2 ok"), "got:\n{beat}");
    let _ = fs::remove_dir_all(&dir);
}

/// The service runs a staged translated manifest and deletes it with the run, so the
/// `confirm:` line it hands back must name the manifest the caller passed.
#[test]
fn the_confirm_line_names_the_manifest_the_caller_passed() {
    let caller = "C:\\work\\manifest.json";
    let staged = "/home/ubuntu/.swarm/service/manifest-abc/manifest.json";
    let argv = vec![caller.to_string(), "--args".to_string(), "{}".to_string()];
    let (key, original) =
        swarm::wsl::exec::confirm_ref_env(&argv).expect("the caller's manifest reference");
    assert_eq!(key, "SWARM_CONFIRM_REF");
    assert_eq!(
        original, caller,
        "the first non-flag argument is the manifest"
    );

    // SAFETY: no other test in this binary reads this variable.
    unsafe { std::env::set_var(&key, &original) };
    let line = swarm::validated::confirm_line(staged, None, "tok");
    unsafe { std::env::remove_var(&key) };

    assert!(
        line.contains(caller),
        "the caller's path is printed:\n{line}"
    );
    assert!(!line.contains(staged), "the staged copy is not:\n{line}");
}

fn assert_ask_rows(rows: &[Value]) {
    let start = rows
        .iter()
        .enumerate()
        .filter(|(_, v)| v.get("event").and_then(Value::as_str) == Some("run-start"))
        .map(|(i, _)| i)
        .next_back()
        .expect("an ask run-start");
    assert_eq!(rows[start]["ask"], "a");
    let after = &rows[start + 1..];
    let running = after
        .iter()
        .position(|r| r.get("id").and_then(Value::as_str) == Some("a") && r["state"] == "running")
        .expect("the asked leaf is logged running");
    let restored = after
        .iter()
        .skip(running + 1)
        .find(|r| r.get("id").and_then(Value::as_str) == Some("a") && r["state"] == "ok")
        .expect("its old state is written back");
    assert!(restored.get("tokens").is_some(), "with the combined tokens");
}

/// The ask writes the asked leaf as running before it works and writes its old state back
/// at the end, whether or not the answer worked, so `status` is never left on "pending".
#[tokio::test]
async fn an_ask_logs_the_asked_leaf_running_then_restores_its_state() {
    let dir: PathBuf = swarm::temp_dir::swarm_temp_dir("vis-ask-rows-").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok", "ok", "ok", "fail"] }));
    let io = Io::live();
    run(
        &dir,
        &shim,
        &json!([leaf(&dir, "a", "A"), leaf(&dir, "b", "B")]),
        &io,
        false,
        &[],
    )
    .await;

    let results_dir = dir.join("run");
    let cfg = merged_config(&dir, &shim, &json!({}));
    let gov = no_repo_gov(&dir.join("home"));
    let opts = AskOptions {
        plugin_root: &dir,
        state_dir: &dir.join("state"),
        model_override: None,
        io: &io,
        governance_io: &gov,
    };
    let answer = ask_leaf(&results_dir, "a", "why?", &cfg, &opts)
        .await
        .expect("ask runs");
    assert!(
        answer.get("ok").and_then(Value::as_bool).unwrap_or(false),
        "answer: {answer}"
    );

    let read_rows = || -> Vec<Value> {
        fs::read_to_string(results_dir.join("run.log"))
            .unwrap()
            .lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .collect()
    };
    assert_ask_rows(&read_rows());

    let failed = ask_leaf(&results_dir, "a", "and again?", &cfg, &opts)
        .await
        .expect("the second ask runs");
    assert_eq!(
        failed.get("ok").and_then(Value::as_bool),
        Some(false),
        "a failed ask: {failed}"
    );

    let text = fs::read_to_string(results_dir.join("run.log")).unwrap();
    let rows: Vec<Value> = text
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .collect();
    assert_ask_rows(&rows);
    let snap = read_run_log(&text, clock::now_ms());
    let a = snap.tasks.iter().find(|t| t.id == "a").unwrap();
    let b = snap.tasks.iter().find(|t| t.id == "b").unwrap();
    assert_eq!(a.state, swarm::task_state::TaskState::Ok, "a failed ask does not downgrade the leaf");
    assert_eq!(b.state, swarm::task_state::TaskState::Ok, "the other leaf keeps its state");
    let _ = fs::remove_dir_all(&dir);
}

/// `swarm run` shows its roster while the leaf is still held open, not only at the end.
#[test]
fn a_run_prints_its_roster_while_a_leaf_works() {
    let dir = swarm::temp_dir::swarm_temp_dir("vis-live-").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["wait"] }));
    assert!(Command::new("git").args(["init", "-q"]).current_dir(&dir).status().unwrap().success());
    let printed = dir.join("stdout.txt");
    let mut child = binary_run(&dir, &dir, &shim)
        .stdout(Stdio::from(fs::File::create(&printed).unwrap()))
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let shown = || fs::read_to_string(&printed).unwrap_or_default();
    let deadline = Instant::now() + Duration::from_secs(60);
    while !shown().contains("1 running") && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let live = shown();
    let still_open = child.try_wait().unwrap().is_none();
    fs::write(dir.join("release"), "").unwrap();
    let ended = child.wait().unwrap();
    assert!(live.contains("alpha") && live.contains("1 running"), "printed while held:\n{live}");
    assert!(still_open, "the run ended before its leaf was released");
    assert!(!live.contains("swarm complete"), "{live}");
    assert!(ended.success() && shown().contains("swarm complete"), "{}", shown());
    let _ = fs::remove_dir_all(&dir);
}

/// Piping `serve restart` ends once the command does: the dashboard it leaves behind holds
/// none of the caller's output, even when the installed launcher started the engine.
#[cfg(windows)]
#[test]
fn a_piped_dashboard_restart_returns() {
    use std::io::Read;

    let dir = swarm::temp_dir::swarm_temp_dir("vis-restart-").unwrap();
    let state = dir.join("state");
    let plugin = dir.join("plugin");
    fs::create_dir_all(plugin.join("bin")).unwrap();
    fs::create_dir_all(&state).unwrap();
    // Both are held until both are known, so they differ.
    let free = [(); 2].map(|()| std::net::TcpListener::bind("127.0.0.1:0").unwrap());
    let [port, asked_port] = free.map(|l| l.local_addr().unwrap().port());
    let cfg = json!({ "dashboard": { "port": port, "bind": "127.0.0.1", "tray": false } });
    fs::write(state.join("config.json"), cfg.to_string()).unwrap();
    let defaults = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().join("config.default.json");
    fs::copy(defaults, plugin.join("config.default.json")).unwrap();
    let registry = dir.join("installed_plugins.json");
    let entry = json!([{ "scope": "user", "installPath": plugin.to_string_lossy() }]);
    let doc = json!({ "version": 2, "plugins": { swarm::host::PLUGIN_KEY: entry } });
    fs::write(&registry, doc.to_string()).unwrap();
    let engine = plugin.join("bin").join("swarm.exe");
    let launcher = dir.join("swarm-resolver.exe");
    fs::copy(env!("CARGO_BIN_EXE_swarm"), &engine).unwrap();
    fs::copy(env!("CARGO_BIN_EXE_swarm"), &launcher).unwrap();
    let command = |verb: &str| {
        let mut c = Command::new(&launcher);
        c.args(["bin/swarm.mjs", "serve", verb])
            .env("SWARM_HOME", &state)
            .env_remove("SWARM_CONFIG")
            .env("SWARM_PLUGIN_REGISTRY", &registry);
        c
    };

    let mut child =
        command("restart").args(["--port", &asked_port.to_string()]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
    let mut pipe = child.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut said = String::new();
        let _ = pipe.read_to_string(&mut said);
        let _ = tx.send(said);
    });
    let said = rx.recv_timeout(Duration::from_secs(25));
    let _ = command("stop").stdout(Stdio::null()).stderr(Stdio::null()).status();
    let _ = child.wait();
    let said = said.expect("the restarted dashboard still holds the caller's pipe");
    assert!(said.contains("dashboard: restarted pid"), "{said}");
    assert!(said.contains(&format!(":{asked_port}")), "--port was dropped:\n{said}");
    let _ = fs::remove_dir_all(&dir);
}

/// A detached process needs a console of its own, hidden. With none, the first console program
/// it starts opens a window on the operator's screen.
#[cfg(windows)]
#[test]
fn a_detached_process_has_a_hidden_console() {
    let dir = swarm::temp_dir::swarm_temp_dir("vis-detached-").unwrap();
    let log = dir.join("console.txt");
    let script = r#"Add-Type -Name W -Namespace P -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint GetConsoleCP(); [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);'; "console=$([P.W]::GetConsoleCP() -ne 0) visible=$([P.W]::IsWindowVisible([P.W]::GetConsoleWindow())) done""#;
    let args = ["-NoProfile", "-NonInteractive", "-Command", script].map(std::ffi::OsString::from);
    swarm::process::spawn_detached("powershell.exe".as_ref(), &args, &[], Some(&log)).unwrap();
    let said = || fs::read_to_string(&log).unwrap_or_default();
    let deadline = Instant::now() + Duration::from_secs(60);
    while !said().contains("done") && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(said().contains("console=True visible=False"), "{}", said());
    let _ = fs::remove_dir_all(&dir);
}
