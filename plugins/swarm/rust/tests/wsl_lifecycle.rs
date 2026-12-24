use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;

use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::derived_config::derive_config;
use swarm::wsl::doctor::{DoctorProbes, run_doctor};
use swarm::wsl::lifecycle::{
    complete_agy_registration, render_install_sync_script, render_install_unit_script,
    render_shim_text, render_unit_text,
};
use swarm::wsl::plugin_copy::{COMPLETE_MARKER, ensure_plugin_copy, prune_plugin_copies};
use swarm::wsl::route::{affinity_for, should_forward};

#[test]
fn unit_and_shim_escape_specials_and_reference_no_node() {
    let unit = render_unit_text("/home/u/a\"b$c%d", "/home/u/.swarm", "ubuntu", "/usr/bin");
    assert!(unit.contains("ExecStart=\"/home/u/a\\\"b$$c%%d/bin/swarm\" service run"));
    assert!(!unit.to_ascii_lowercase().contains("node"));
    assert!(unit.contains("SWARM_HOME=/home/u/.swarm"));
    assert!(unit.contains("WSL_DISTRO_NAME=ubuntu"));

    let shim = render_shim_text("/home/u/it's/copy", "/mnt/c/Users/u/.swarm");
    assert!(shim.contains("export SWARM_HOME='/mnt/c/Users/u/.swarm'"));
    assert!(shim.contains("service \"$@\""));
    assert!(!shim.to_ascii_lowercase().contains("node"));
}

#[test]
fn plugin_copy_identity_exclusions_retention_and_agy_complete() {
    let tmp = swarm_temp_dir("wsl-copy-").unwrap();
    let src = tmp.join("plugin");
    let copies = tmp.join("copies");
    fs::create_dir_all(src.join("bin")).unwrap();
    fs::create_dir_all(src.join("rust/target")).unwrap();
    fs::write(src.join("package.json"), r#"{"version":"0.4.1"}"#).unwrap();
    fs::write(src.join("bin/swarm.exe"), "windows-exe").unwrap();
    fs::write(src.join("rust/target/ignored"), "junk").unwrap();
    fs::write(src.join("README.md"), "hello").unwrap();

    let (id1, dir1, complete1) = ensure_plugin_copy(&src, &copies, None).unwrap();
    assert!(id1.starts_with("0.4.1+"));
    assert!(!complete1, "no Linux bin/swarm yet");
    assert!(!dir1.join("bin/swarm.exe").exists(), "generated exe excluded");
    assert!(!dir1.join("rust/target").exists(), "rust/target excluded");

    // Simulate 4 completed copies + 2 pending copies and verify bounded retention
    for i in 1..=4 {
        let d = copies.join(format!("0.4.{i}+aaa"));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(COMPLETE_MARKER), "{}").unwrap();
    }
    let mut pinned = HashSet::new();
    pinned.insert("0.4.1+aaa".to_string());
    let removed = prune_plugin_copies(&copies, &pinned);
    assert!(!removed.is_empty());
    assert!(copies.join("0.4.1+aaa").exists(), "pinned copy kept");

    // agy-complete flips pending record when bin/swarm exists
    fs::create_dir_all(dir1.join("bin")).unwrap();
    fs::write(dir1.join(".swarm-agy-pending"), r#"{"complete":false}"#).unwrap();
    fs::write(dir1.join("bin/swarm"), "#!/bin/sh\n").unwrap();
    assert!(complete_agy_registration(&dir1, &id1).unwrap());
    let rec = fs::read_to_string(dir1.join(".swarm-agy-pending")).unwrap();
    assert!(rec.contains("\"complete\": true"));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn derive_config_route_affinity_and_doctor_matrix() {
    let win_cfg = json!({
        "wsl": { "distro": "ubuntu", "treeRoot": "~/.swarm/.worktrees" },
        "claudePath": "C:\\Users\\u\\claude.exe",
        "notifyCmd": "node \"C:\\tools\\notify.mjs\""
    });
    let derived = derive_config(&win_cfg, "/home/u", "/mnt").unwrap();
    assert!(derived["wsl"].is_null());
    assert_eq!(derived["treeRoot"], "/home/u/.swarm/.worktrees");
    assert_eq!(derived["claudePath"], "/mnt/c/Users/u/claude.exe");
    assert!(derived["notifyCmd"].as_str().unwrap().contains("/mnt/c/tools/notify.mjs"));

    let env_ok = HashMap::from([("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string())]);
    assert!(should_forward("run", &win_cfg, "win32", &HashMap::new(), None).unwrap());
    assert!(!should_forward("run", &win_cfg, "win32", &HashMap::new(), Some("windows")).unwrap());
    assert!(should_forward("run", &win_cfg, "linux", &env_ok, None).unwrap());
    let env_bad = HashMap::from([("WSL_DISTRO_NAME".to_string(), "debian".to_string())]);
    assert!(should_forward("run", &win_cfg, "linux", &env_bad, None).is_err());

    let tmp = swarm_temp_dir("wsl-aff-").unwrap();
    fs::write(tmp.join("run.log"), "{}\n").unwrap();
    let aff = affinity_for(&tmp, Some("wsl"));
    assert!(aff.refusal.as_deref().is_some_and(|s| s.contains("windows")));
    let _ = fs::remove_dir_all(&tmp);

    let checks = run_doctor(&DoctorProbes {
        wsl_configured: true,
        distro: Some("ubuntu".to_string()),
        token_present: true,
        health_ok: true,
        health_version: Some("0.4.1".to_string()),
        expected_version: Some("0.4.1".to_string()),
        live_count: 1,
        copy_complete: true,
        launcher_present: true,
        agy_state: Some("complete".to_string()),
    });
    assert!(checks.iter().all(|c| c.ok));
}

#[test]
fn install_sync_script_strips_win_exe_fetches_linux_bin_and_unit_restarts() {
    let sync = render_install_sync_script(
        "/mnt/c/plugin",
        "/home/u/.swarm/plugin/0.4.2+abc",
        "/home/u",
        "/mnt/c/Users/u/.swarm",
        "0.4.2+abc",
    );
    assert!(sync.contains("rm -f '/home/u/.swarm/plugin/0.4.2+abc/bin/swarm.exe'"));
    assert!(sync.contains("sh '/home/u/.swarm/plugin/0.4.2+abc/bin/fetch-binary.sh'"));
    assert!(sync.contains("'/home/u/.swarm/fetch/0.4.2+abc'"));
    assert!(sync.contains("'/mnt/c/Users/u/.swarm'"));
    assert!(sync.contains("'/home/u/.swarm/plugin/0.4.2+abc/bin/release.json'"));
    assert!(sync.contains("'/home/u/.swarm/plugin/0.4.2+abc/bin/swarm'"));
    assert!(sync.contains("'/home/u/.swarm/bin/0.4.2+abc/swarm'"));
    assert!(sync.contains("'0.4.2+abc'"));
    assert!(sync.contains("fetch.log"));

    let unit_script = render_install_unit_script("[Unit]\n", "#!/bin/sh\n");
    assert!(unit_script.contains("systemctl --user daemon-reload"));
    assert!(unit_script.contains("systemctl --user enable swarm-service"));
    assert!(unit_script.contains("systemctl --user restart swarm-service"));
}

#[cfg(unix)]
#[test]
fn install_sync_script_executes_fetcher_and_verifies_linux_binary() {
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    let tmp = swarm_temp_dir("wsl-sync-exec-").unwrap();
    let src = tmp.join("src");
    let copy_dir = tmp.join("home/.swarm/plugin/0.4.2+xyz");
    let home = tmp.join("home");
    let state = tmp.join("win-state");
    fs::create_dir_all(src.join("bin")).unwrap();
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&state).unwrap();
    fs::write(src.join("bin/swarm.exe"), "windows-pe").unwrap();
    fs::write(src.join("bin/release.json"), r#"{"tag":"0.4.2"}"#).unwrap();
    let fake_fetcher = src.join("bin/fetch-binary.sh");
    fs::write(
        &fake_fetcher,
        "#!/bin/sh\nset -eu\nprintf '%s\\n' \"$@\" > \"$4.args\"\nprintf '#!/bin/sh\\nexit 0\\n' > \"$4\"\nchmod +x \"$4\"\n",
    )
    .unwrap();
    fs::set_permissions(&fake_fetcher, fs::Permissions::from_mode(0o755)).unwrap();

    let script = render_install_sync_script(
        src.to_str().unwrap(),
        copy_dir.to_str().unwrap(),
        home.to_str().unwrap(),
        state.to_str().unwrap(),
        "0.4.2+xyz",
    );
    let out = Command::new("sh").args(["-c", &script]).output().unwrap();
    assert!(
        out.status.success(),
        "sync script failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!copy_dir.join("bin/swarm.exe").exists(), "swarm.exe removed");
    assert!(copy_dir.join("bin/swarm").is_file(), "Linux binary fetched");
    let args: Vec<String> = fs::read_to_string(copy_dir.join("bin/swarm.args"))
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(args.len(), 7, "all 7 positional args passed to fetch-binary.sh");
    assert_eq!(args[5], copy_dir.to_str().unwrap());
    assert_eq!(args[6], "0.4.2+xyz");

    // Failing fetcher must fail loudly with fetch.log pointer
    let copy_dir_fail = tmp.join("home/.swarm/plugin/0.4.2+fail");
    fs::write(&fake_fetcher, "#!/bin/sh\nexit 0\n").unwrap();
    let fail_script = render_install_sync_script(
        src.to_str().unwrap(),
        copy_dir_fail.to_str().unwrap(),
        home.to_str().unwrap(),
        state.to_str().unwrap(),
        "0.4.2+fail",
    );
    let fail_out = Command::new("sh").args(["-c", &fail_script]).output().unwrap();
    assert!(!fail_out.status.success(), "missing bin/swarm must fail");
    assert!(String::from_utf8_lossy(&fail_out.stderr).contains("fetch.log"));

    let _ = fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn hold_until_idle_waits_through_grace_window_then_exits_when_idle() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let polls = Arc::new(AtomicUsize::new(0));
    let polls_srv = Arc::clone(&polls);

    let srv = tokio::spawn(async move {
        // Sequence: 0, 0 (during grace), 1, 1 (active), 0 (done -> hold exits)
        let seq = [0u64, 0, 1, 1, 0];
        for live in seq {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 1024];
            let _ = sock.read(&mut buf).await;
            polls_srv.fetch_add(1, Ordering::SeqCst);
            let body = format!("{{\"protocol\":\"v1\",\"version\":\"0.4.5\",\"live\":{live}}}\n");
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let base = format!("http://{addr}/v1");
    swarm::wsl::client::hold_until_idle(
        &base,
        "tok",
        Duration::from_secs(5),
        Duration::from_millis(30),
    )
    .await;
    let _ = srv.await;
    assert_eq!(
        polls.load(Ordering::SeqCst),
        5,
        "hold must survive initial live=0 polls during grace, wait through live=1, and exit on final live=0"
    );
}

/// Runs the hold against a fake service that treats each health check as `script` says:
/// `(live, delay)` answers after `delay`, and `(-1, spell)` drops every check for `spell`.
/// Returns how many script steps the hold reached.
async fn hold_against(script: Vec<(i64, std::time::Duration)>, grace: std::time::Duration) -> usize {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{Duration, Instant};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let reached = Arc::new(AtomicUsize::new(0));
    let steps = Arc::clone(&reached);
    let srv = tokio::spawn(async move {
        for (live, wait) in script {
            let (mut sock, _) = listener.accept().await.unwrap();
            steps.fetch_add(1, Ordering::SeqCst);
            if live < 0 {
                drop(sock);
                let until = Instant::now() + wait;
                while let Ok(Ok(_)) = tokio::time::timeout_at(until.into(), listener.accept()).await {}
                continue;
            }
            let _ = sock.read(&mut [0u8; 1024]).await;
            tokio::time::sleep(wait).await;
            let body = format!("{{\"live\":{live}}}");
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = sock.write_all((head + &body).as_bytes()).await;
        }
    });
    let hold = swarm::wsl::client::hold_until_idle(&base, "tok", grace, Duration::from_millis(30));
    tokio::time::timeout(Duration::from_secs(20), hold).await.expect("the hold must end");
    srv.abort();
    reached.load(Ordering::SeqCst)
}

#[tokio::test]
async fn hold_outlasts_a_slow_answer_and_a_spell_without_answers() {
    use std::time::Duration;
    let (now, spell) = (Duration::ZERO, Duration::from_millis(2500));
    let slow = vec![(1, now), (1, spell), (1, now), (0, now)];
    let silent = vec![(1, now), (-1, spell), (1, now), (0, now)];
    let grace = Duration::from_secs(10);
    let reached = tokio::join!(hold_against(slow, grace), hold_against(silent, grace));
    assert_eq!(reached, (4, 4), "the hold let the distro go while a run was live (slow, silent)");
}

#[tokio::test]
async fn hold_ends_once_the_service_stays_unreachable() {
    use std::time::Duration;
    let gone = vec![(1, Duration::ZERO), (-1, Duration::from_secs(60))];
    assert_eq!(hold_against(gone, Duration::from_millis(500)).await, 2);
}

#[tokio::test]
async fn a_service_that_takes_seconds_to_answer_is_still_healthy() {
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1", listener.local_addr().unwrap());
    let srv = tokio::spawn(async move {
        drop(listener.accept().await.unwrap()); // still starting: the first caller is cut off
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let _ = sock.read(&mut [0u8; 1024]).await;
                tokio::time::sleep(Duration::from_millis(2_500)).await;
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\n{\"live\":1}").await;
            });
        }
    });
    let status = swarm::wsl::client::health_now(&base, "tok").await;
    let health = swarm::wsl::client::wait_for_health(&base, "tok", Duration::from_secs(8)).await;
    srv.abort();
    assert_eq!(status.expect("status gave up on a service that was starting")["live"], 1);
    assert_eq!(health.expect("a slow answer is not a dead service")["live"], 1);
}
