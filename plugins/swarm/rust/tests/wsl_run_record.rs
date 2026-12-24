//! A run that executed in WSL says so once it ends, and its branches reach the requester's repo.
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use swarm::wsl::forward::fetch_run_branches;
use swarm::wsl::route::affinity_for;
use swarm::wsl::run_record::{branch_transfers, file_record, hands_back};
use swarm::wsl::service::{ServiceConfig, start_service};
use swarm::wsl_record::read_wsl_record;

fn git(dir: &Path, args: &[&str]) -> String {
    let who = ["-c", "user.name=t", "-c", "user.email=t@t"];
    let out = Command::new("git").args(who).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn record(name: &str, logical: &Path) -> String {
    let map = json!([{ "name": name, "logical": logical.to_string_lossy() }]);
    json!({ "host": "wsl:ubuntu", "pathMap": map }).to_string()
}

#[test]
fn a_finished_wsl_run_is_sent_back_to_wsl() {
    let dir = swarm::temp_dir::swarm_temp_dir("wsl-record-").unwrap();
    fs::write(dir.join("summary.json"), "{}").unwrap();
    assert_eq!(affinity_for(&dir, None).route, Some("local"));
    file_record(&dir, &record("one", &dir)).unwrap();
    let sent = affinity_for(&dir, None);
    assert_ne!(sent.route, Some("local"), "{sent:?}");
    assert!(sent.notice.is_none(), "{sent:?}");

    file_record(&dir, &record("two", &dir)).unwrap();
    let kept = read_wsl_record(&dir).unwrap().unwrap();
    let names: Vec<&Value> = kept["pathMap"].as_array().unwrap().iter().map(|e| &e["name"]).collect();
    assert_eq!(names, ["two", "one"], "a resume keeps the earlier attempt's clone");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn finished_branches_reach_the_requesters_repo() {
    let dir = swarm::temp_dir::swarm_temp_dir("wsl-hand-back-").unwrap();
    let (requester, clones, run) = (dir.join("repo"), dir.join("clones"), dir.join("run"));
    for d in [&requester, &clones, &run] {
        fs::create_dir_all(d).unwrap();
    }
    git(&requester, &["init", "-q"]);
    git(&requester, &["commit", "-q", "--allow-empty", "-m", "base"]);
    git(&clones, &["clone", "-q", &requester.to_string_lossy(), "demo"]);
    let clone = clones.join("demo");
    git(&clone, &["config", "swarm.logicalRepo", &requester.to_string_lossy()]);
    git(&clone, &["checkout", "-q", "-b", "swarm/feat"]);
    git(&clone, &["commit", "-q", "--allow-empty", "-m", "leaf work"]);
    let tip = git(&clone, &["rev-parse", "HEAD"]);
    file_record(&run, &record("demo", &requester)).unwrap();
    let kept = json!([{ "branch": "swarm/feat" }, { "branch": "swarm/swept" }]);
    fs::write(run.join("summary.json"), json!({ "worktreesKept": kept }).to_string()).unwrap();

    let all = branch_transfers(&run, &clones).unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0]["branches"], json!([{ "branch": "swarm/feat", "sha": tip }]));

    // A run that ended in an engine error has results but no summary.
    fs::remove_file(run.join("summary.json")).unwrap();
    fs::create_dir_all(run.join("results")).unwrap();
    fs::write(run.join("results/a.json"), json!({ "branch": "swarm/feat" }).to_string()).unwrap();
    assert_eq!(branch_transfers(&run, &clones).unwrap(), all);

    let running = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok".to_string())),
        version: "0".to_string(),
        clone_root: Some(clones.clone()),
        runs_root: None,
        service_dir: None,
        snapshot_min_age: std::time::Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base = swarm::wsl::client::service_base_url(running.port());
    let transfer = all[0].clone();
    let (fetched, failed) =
        tokio::task::spawn_blocking(move || fetch_run_branches(&transfer, &base, "tok")).await.unwrap();
    assert!(failed.is_empty(), "{failed:?}");
    assert_eq!(fetched, [("swarm/feat".to_string(), tip.clone())]);
    assert_eq!(git(&requester, &["rev-parse", "refs/heads/swarm/feat"]), tip);
    running.shutdown();
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn only_commands_that_settle_a_run_hand_branches_back() {
    let argv = |s: &str| s.split(' ').map(str::to_string).collect::<Vec<_>>();
    assert!(hands_back("run", &argv("plan.json --confirm t"), 1));
    assert!(!hands_back("run", &argv("plan.json"), 0), "a preview");
    assert!(hands_back("wait", &argv("dir"), 0) && !hands_back("wait", &argv("dir"), 3));
    assert!(!hands_back("prune", &argv("dir"), 0));
}

/// The service gives the engine its record, then announces the branches of the run it named.
#[cfg(unix)]
#[tokio::test]
async fn the_service_announces_a_finished_runs_branches() {
    use std::os::unix::fs::PermissionsExt;
    use swarm::wsl::protocol::ExecFrame;

    let dir = swarm::temp_dir::swarm_temp_dir("wsl-announce-").unwrap();
    let (root, clones, run) = (dir.join("copy"), dir.join("clones"), dir.join("run"));
    for d in [&root.join("bin"), &clones.join("demo"), &run] {
        fs::create_dir_all(d).unwrap();
    }
    git(&clones.join("demo"), &["init", "-q", "-b", "swarm/feat"]);
    git(&clones.join("demo"), &["commit", "-q", "--allow-empty", "-m", "leaf work"]);
    file_record(&run, &record("demo", &dir)).unwrap();
    let kept = json!({ "worktreesKept": [{ "branch": "swarm/feat" }] });
    fs::write(run.join("summary.json"), kept.to_string()).unwrap();
    let engine = root.join("bin").join("swarm");
    let script = format!("#!/bin/sh\necho \"record $SWARM_WSL_RECORD\"\necho \"resultsDir: {}\"\n", run.display());
    fs::write(&engine, script).unwrap();
    fs::set_permissions(&engine, fs::Permissions::from_mode(0o755)).unwrap();

    let handler = swarm::wsl::exec::make_default_exec_handler(root, dir.join("state"), Some(clones), None);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let (_abort, abort_rx) = tokio::sync::oneshot::channel();
    let req = json!({ "cmd": "run", "argv": ["plan.json", "--confirm", "t"], "cwd": dir.to_string_lossy() });
    assert_eq!(handler(req, tx, abort_rx).await, 0);
    let mut frames = Vec::new();
    while let Some(frame) = rx.recv().await {
        frames.push(frame);
    }
    let said = format!("{frames:?}");
    assert!(said.contains("record {") && said.contains("pathMap"), "{said}");
    assert!(
        matches!(frames.last(), Some(ExecFrame::Git { git }) if git["branches"][0]["branch"] == "swarm/feat"),
        "{said}"
    );
    let _ = fs::remove_dir_all(&dir);
}
