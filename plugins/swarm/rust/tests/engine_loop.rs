//! Behaviour of the run loop itself: what a skipped step hands on, which members of a
//! shared tree are checked, and how a run stops.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, run, write_shim};

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git").args(args).current_dir(dir).output().unwrap();
    assert!(
        out.status.success(),
        "git {:?}: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

/// A git repo with one commit, for leaves that share a worktree.
fn repo_with_commit(dir: &Path) -> PathBuf {
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q"]);
    git(&repo, &["config", "user.email", "t@t.local"]);
    git(&repo, &["config", "user.name", "T"]);
    fs::write(repo.join("README.md"), "hello\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    repo
}

fn shared_leaf(dir: &Path, repo: &Path, id: &str, after: &[&str]) -> Value {
    let mut t = leaf(dir, id, &format!("ALPHA {id}"));
    t["cwd"] = json!(repo.to_string_lossy().replace('\\', "/"));
    t["worktreeName"] = json!("shared");
    t["after"] = json!(after);
    t
}

fn call_with_prompt(dir: &Path, needle: &str) -> Value {
    calls(dir)
        .into_iter()
        .find(|c| {
            c["args"]
                .as_array()
                .is_some_and(|a| a.iter().any(|s| s.as_str().is_some_and(|s| s.contains(needle))))
        })
        .unwrap_or_else(|| panic!("no dispatch carried {needle}"))
}

fn task_row<'a>(summary: &'a Value, id: &str) -> &'a Value {
    summary["tasks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap_or_else(|| panic!("no summary row for {id}"))
}

fn dispatched_text(dir: &Path) -> String {
    calls(dir)
        .iter()
        .flat_map(|c| c["args"].as_array().cloned().unwrap_or_default())
        .filter_map(|a| a.as_str().map(str::to_string))
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn a_finished_leaf_below_a_still_skipped_step_is_not_started_again() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-skip-reuse").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let mut last = leaf(&dir, "last", "ALPHA");
    last["after"] = json!(["extra"]);
    let tasks = json!([
        { "id": "list", "compute": "true" },
        {
            "id": "extra",
            "after": ["list"],
            "when": { "from": "list", "expr": "value == false" },
            "compute": "true"
        },
        last,
    ]);
    let io = Io::live();
    let first = run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert!(first.ok);
    assert_eq!(calls(&dir).len(), 1);

    let second = run(&dir, &shim, &tasks, &io, false, &[]).await;

    assert!(second.ok);
    assert_eq!(
        calls(&dir).len(),
        1,
        "a finished leaf below a still-skipped step must not start again"
    );
    assert!(second.nothing_reexecuted);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_when_that_turns_true_resumes_its_leaf_with_the_new_output() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-when-true").unwrap();
    let shim = write_shim(&dir, &json!({ "beta": ["fail"] }));
    let mut last = leaf(&dir, "last", "BETA OUT={{result:gated}}");
    last["after"] = json!(["gated"]);
    let tasks = json!([
        { "id": "gate", "compute": "false" },
        {
            "id": "gated",
            "after": ["gate"],
            "when": { "from": "gate", "expr": "value == true" },
            "compute": "\"YES\""
        },
        last,
    ]);
    let io = Io::live();
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert_eq!(codex_shim::beta_resumes(&dir), [None]);

    // Its input is still reused, but the value the `when` reads has changed since last run.
    let gate_path = dir.join("run").join("results").join("gate.json");
    let mut gate: Value = serde_json::from_str(&fs::read_to_string(&gate_path).unwrap()).unwrap();
    gate["outputJson"] = json!(true);
    fs::write(&gate_path, gate.to_string()).unwrap();

    run(&dir, &shim, &tasks, &io, false, &[]).await;

    assert_eq!(codex_shim::beta_resumes(&dir), [None, codex_shim::sid("b-1")]);
    let sent = dispatched_text(&dir);
    assert!(sent.contains("OUT=YES"), "the resumed leaf must see the new output: {sent}");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_output_dir_exists_before_the_leaf_starts() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-output-dir").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let out_dir = dir.join("out").join("deep");
    let mut t = leaf(&dir, "alpha", "ALPHA");
    t["cwd"] = json!(out_dir.to_string_lossy().replace('\\', "/"));
    t["outputDir"] = json!(out_dir.to_string_lossy().replace('\\', "/"));
    let out = run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    assert!(out.ok, "the leaf must run with its outputDir as its cwd");
    assert!(out_dir.is_dir());
    assert_eq!(calls(&dir).len(), 1, "the leaf started, so the directory existed when it did");
    assert!(Path::new(calls(&dir)[0]["cwd"].as_str().unwrap()).ends_with("out/deep"));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_skipped_step_reads_as_nothing() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-skip-value").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["ok"] }));
    let mut shown = leaf(&dir, "shown", "A{{result:gated}}B");
    shown["after"] = json!(["gated"]);
    let tasks = json!([
        { "id": "gate", "compute": "true" },
        {
            "id": "gated",
            "after": ["gate"],
            "when": { "from": "gate", "expr": "value == false" },
            "compute": "1 + 1"
        },
        { "id": "seen", "after": ["gated"], "compute": "deps.gated == null" },
        shown,
    ]);
    let out = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;

    assert!(out.ok);
    let gated = task_row(&out.summary, "gated");
    assert_eq!(gated["state"], "skipped");
    assert_eq!(gated["output"], "", "a skipped step must inline nothing");
    assert!(gated["outputJson"].is_null(), "an expression over a skipped step must see null");
    assert_eq!(task_row(&out.summary, "seen")["outputJson"], json!(true));
    let sent = dispatched_text(&dir);
    assert!(sent.contains("AB"), "the skipped result must reach the model empty: {sent}");
    assert!(!sent.contains("skipped (when=false)"), "the skip marker must not reach the model");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn only_the_last_leaf_of_a_shared_tree_is_commit_checked() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-shared-tree").unwrap();
    let repo = repo_with_commit(&dir);
    let shim = write_shim(&dir, &json!({ "alpha": ["leave", "leave", "leave"] }));
    let tasks = json!([
        shared_leaf(&dir, &repo, "one", &[]),
        shared_leaf(&dir, &repo, "two", &["one"]),
        shared_leaf(&dir, &repo, "three", &["two"]),
    ]);
    let out = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;

    let one = task_row(&out.summary, "one");
    assert_eq!(one["state"], "ok", "a middle leaf must not be failed for edits left for the next");
    assert_eq!(one["branch"], "swarm/shared");
    assert!(one["worktree"].is_string(), "a middle member records where it worked");
    assert_eq!(task_row(&out.summary, "two")["state"], "ok");
    assert!(
        call_with_prompt(&dir, "ALPHA two")["sawLeftover"] == json!(true),
        "the next leaf sees the edits its predecessor left"
    );
    let three = task_row(&out.summary, "three");
    assert_eq!(three["state"], "failed");
    assert_eq!(three["errorCode"], "UNCOMMITTED_WORK", "the last leaf still owns the tree");
    assert_eq!(
        out.summary["worktreesKept"].as_array().map(Vec::len),
        Some(1),
        "one tree is reported once, from the last member"
    );
    assert_eq!(three["worktree"], one["worktree"]);
    let sent = dispatched_text(&dir);
    assert!(
        sent.contains("a tree shared by one, two, three"),
        "the re-ask must name every member: {sent}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn an_integrate_step_can_name_a_middle_member_of_a_shared_tree() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-integrate-middle").unwrap();
    let repo = repo_with_commit(&dir);
    let shim = write_shim(&dir, &json!({ "alpha": ["leave", "leave-committed"] }));
    let mut one = shared_leaf(&dir, &repo, "one", &[]);
    one["allowedTools"] = json!("Bash(git commit) Edit Write");
    let mut two = shared_leaf(&dir, &repo, "two", &["one"]);
    two["allowedTools"] = json!("Bash(git commit) Edit Write");
    let tasks = json!([
        one,
        two,
        {
            "id": "merge",
            "cwd": repo.to_string_lossy().replace('\\', "/"),
            "originalCwd": repo.to_string_lossy().replace('\\', "/"),
            "after": ["one", "two"],
            "integrate": { "into": "merged", "from": ["one"] }
        },
    ]);
    let out = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;

    let merge = task_row(&out.summary, "merge");
    assert_eq!(merge["state"], "ok");
    let merged = merge["outputJson"]["merged"].as_array().expect("merged branches");
    assert!(
        merged.iter().any(|b| b == "swarm/shared"),
        "the middle member's branch must be merged, not its task id: {merged:?}"
    );
    let tree = PathBuf::from(merge["worktree"].as_str().unwrap());
    assert!(tree.join("left.txt").exists(), "the middle member's commits reached the merge");
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn a_slow_tree_listing_is_not_overlapped_by_the_next_beat() {
    use std::collections::HashMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    let dir = swarm::temp_dir::swarm_temp_dir("loop-sampler-beat").unwrap();
    let sampler = swarm::scheduler::tree_sampler::TreeSampler::new();
    let calls = Arc::new(AtomicUsize::new(0));
    let slow = {
        let calls = Arc::clone(&calls);
        move || {
            calls.fetch_add(1, Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(300));
            Ok(HashMap::new())
        }
    };
    sampler.sample_with(&dir, vec![("leaf".to_string(), 1)], slow);
    let fast = {
        let calls = Arc::clone(&calls);
        move || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(HashMap::new())
        }
    };
    sampler.sample_with(&dir, vec![("leaf".to_string(), 1)], fast);
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "a beat while a listing runs is skipped, not queued"
    );

    std::thread::sleep(Duration::from_millis(400));
    let third = {
        let calls = Arc::clone(&calls);
        move || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(HashMap::new())
        }
    };
    sampler.sample_with(&dir, vec![], third);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(calls.load(Ordering::SeqCst), 2, "the next beat after a finished listing runs");
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(windows)]
#[test]
fn a_recorded_grandchild_is_killed_by_the_reap() {
    use std::time::{Duration, Instant};

    let dir = swarm::temp_dir::swarm_temp_dir("loop-sampler-tree").unwrap();
    let results = dir.join("run");
    fs::create_dir_all(&results).unwrap();
    let script = dir.join("parent.mjs");
    fs::write(
        &script,
        "import { spawn } from 'node:child_process';\n\
         import { writeFileSync } from 'node:fs';\n\
         const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });\n\
         c.unref();\n\
         writeFileSync('grandchild.pid', String(c.pid));\n\
         setTimeout(() => {}, 60000);\n",
    )
    .unwrap();
    let mut parent = Command::new("node").arg(&script).current_dir(&dir).spawn().unwrap();
    let parent_pid = parent.id();
    let started = swarm::clock::now_ms();
    swarm::results::log::append_run_log(
        &results,
        &json!({
            "ts": swarm::clock::ms_to_iso(started),
            "event": "leaf-spawn",
            "id": "leaf",
            "pid": parent_pid,
            "startedMs": started,
            "host": "win32:test"
        }),
    )
    .unwrap();

    let pid_file = dir.join("grandchild.pid");
    let deadline = Instant::now() + Duration::from_secs(30);
    while !pid_file.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    let grandchild: u32 = fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();

    let sampler = swarm::scheduler::tree_sampler::TreeSampler::new();
    sampler.sample_with(
        &results,
        vec![("leaf".to_string(), parent_pid)],
        swarm::process_listing::list_processes,
    );
    let log = results.join("run.log");
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut recorded = false;
    while Instant::now() < deadline && !recorded {
        let text = fs::read_to_string(&log).unwrap_or_default();
        recorded = text.contains("\"leaf-tree\"") && text.contains(&grandchild.to_string());
        if !recorded {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    assert!(recorded, "the heartbeat records the grandchild as a leaf-tree row");

    let recs = swarm::leaf_records::read_leaf_records(&results, 15_000).records;
    assert!(
        recs.iter().any(|r| r.tree.iter().any(|p| p.pid == grandchild)),
        "the grandchild is recorded on the leaf's record"
    );
    let out = swarm::reap::reap_end_of_run(&results, &recs, &swarm::reap::ReapOptions::default());
    assert!(
        out.killed.iter().any(|k| k.pid == grandchild),
        "the reap kills the recorded grandchild: {:?}",
        out.killed
    );
    let log_text = fs::read_to_string(&log).unwrap_or_default();
    assert!(
        log_text.contains("\"reaped\":true") || log_text.contains("\"reaped\": true"),
        "a swept leaf is settled as reaped so a later epoch skips it"
    );
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut gone = false;
    while Instant::now() < deadline && !gone {
        gone = swarm::process_listing::list_processes()
            .map(|p| !p.contains_key(&grandchild))
            .unwrap_or(false);
        if !gone {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    assert!(gone, "the grandchild is gone");
    swarm::reap::kill_leaf_process_tree(parent_pid);
    let _ = parent.kill();
    let _ = fs::remove_dir_all(&dir);
}

#[cfg(unix)]
fn wait_for(path: &Path, secs: u64) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while std::time::Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    false
}

#[cfg(unix)]
fn wait_exit(child: &mut std::process::Child, secs: u64) -> bool {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs);
    while std::time::Instant::now() < deadline {
        if child.try_wait().unwrap().is_some() {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    let _ = child.kill();
    false
}

#[cfg(unix)]
#[test]
fn a_signal_stops_the_leaves_and_the_run_resumes() {
    use std::process::{Command as Process, Stdio};

    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    for (signal, reason) in [(libc::SIGINT, "signal:SIGINT"), (libc::SIGTERM, "signal:SIGTERM")] {
        let dir = swarm::temp_dir::swarm_temp_dir("loop-signal").unwrap();
        let repo = repo_with_commit(&dir);
        // A leaf that outlives any sane wait, then succeeds when its run is resumed.
        let shim = write_shim(&dir, &json!({ "alpha": ["hang", "ok"] }));
        let state = dir.join("state");
        fs::create_dir_all(&state).unwrap();
        let cfg_path = dir.join("config.json");
        fs::write(
            &cfg_path,
            json!({
                "allowedRoots": [dir.to_string_lossy().replace('\\', "/")],
                "providers": { "codex": { "enabled": true, "path": shim.to_string_lossy() } },
                "retry": { "backoffMs": 0 },
                "heartbeatSecs": 1
            })
            .to_string(),
        )
        .unwrap();
        let results = dir.join("run");
        let manifest = dir.join("plan.json");
        fs::write(
            &manifest,
            json!({
                "goal": "signal",
                "cwd": repo.to_string_lossy().replace('\\', "/"),
                "resultsDir": results.to_string_lossy().replace('\\', "/"),
                "tasks": [{ "id": "alpha", "prompt": "ALPHA", "provider": "codex", "model": "gpt-6-luna" }]
            })
            .to_string(),
        )
        .unwrap();

        let launch = || {
            Process::new(env!("CARGO_BIN_EXE_swarm"))
                .arg("--plugin-root")
                .arg(plugin_root)
                .arg("--state-dir")
                .arg(&state)
                .arg("run")
                .arg(&manifest)
                .args(["--confirm", "test"])
                .env("SWARM_CONFIRMED", "1")
                .env("SWARM_CONFIG", &cfg_path)
                .env("SWARM_HOME", &state)
                .current_dir(&dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        };

        let mut child = launch();
        assert!(wait_for(&dir.join("calls.jsonl"), 60), "the leaf never started");
        // The signal goes to the engine only; the test process keeps its own disposition.
        unsafe {
            libc::kill(child.id() as i32, signal);
        }
        assert!(wait_exit(&mut child, 60), "the engine did not stop on {reason}");

        let summary: Value =
            serde_json::from_str(&fs::read_to_string(results.join("summary.json")).unwrap()).unwrap();
        assert_eq!(summary["stopped"], json!(true));
        assert_eq!(summary["stopReason"], reason);
        assert_eq!(task_row(&summary, "alpha")["state"], "failed:stopped");

        let mut resumed = launch();
        assert!(wait_exit(&mut resumed, 120), "the resumed run did not finish");
        assert_eq!(resumed.try_wait().unwrap().unwrap().code(), Some(0));
        let rows = calls(&dir);
        assert_eq!(rows.len(), 2, "the resumed run starts the leaf once more");
        let args: Vec<&str> =
            rows[1]["args"].as_array().unwrap().iter().filter_map(|a| a.as_str()).collect();
        let resume_at = args.iter().position(|a| *a == "resume").expect("the leaf resumes its session");
        assert_eq!(args[resume_at + 1], "a-1");
        let _ = fs::remove_dir_all(&dir);
    }
}
