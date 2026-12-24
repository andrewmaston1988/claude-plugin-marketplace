//! What a run shows while it works, and what a re-run keeps, resets or leaves alone.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use swarm::cli::wait::settled_code;
use swarm::io::Io;
use swarm::results::log::write_stop;
use swarm::runlog::{ReadRun, TaskRow, read_run};

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{beta_resumes, calls, leaf, rows, run, write_shim};

fn scratch(name: &str, script: &Value) -> (PathBuf, PathBuf) {
    let dir = swarm::temp_dir::swarm_temp_dir(name).unwrap();
    let shim = write_shim(&dir, script);
    (dir, shim)
}

fn shown(dir: &Path) -> ReadRun {
    read_run(&dir.join("run"), swarm::clock::now_ms(), 15_000).expect("a readable run")
}

fn row<'a>(run: &'a ReadRun, id: &str) -> &'a TaskRow {
    run.tasks.iter().find(|t| t.id == id).unwrap_or_else(|| panic!("no {id} row"))
}

fn result(dir: &Path, id: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(dir.join("run/results").join(format!("{id}.json"))).unwrap()).unwrap()
}

/// The stored result without its `stale` mark, which a later run may add.
fn unmarked(dir: &Path, id: &str) -> Value {
    let mut r = result(dir, id);
    r.as_object_mut().unwrap().remove("stale");
    r
}

/// A settled `list` step whose output is `items`, for a forEach to expand.
fn seed_list(dir: &Path, items: &Value) -> Value {
    let results = dir.join("run/results");
    fs::create_dir_all(&results).unwrap();
    let done = json!({ "id": "list", "ok": true, "state": "ok", "output": items.to_string(), "outputJson": items });
    fs::write(results.join("list.json"), done.to_string()).unwrap();
    json!({ "id": "list", "compute": "true" })
}

fn git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(args).current_dir(repo).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_repo(repo: &Path) {
    fs::create_dir_all(repo.join("sub")).unwrap();
    fs::write(repo.join("sub/seed.txt"), "seed").unwrap();
    git(repo, &["init", "-q"]);
    git(repo, &["add", "."]);
    git(repo, &["config", "user.name", "t"]);
    git(repo, &["config", "user.email", "t@t"]);
    git(repo, &["commit", "-qm", "seed"]);
}

/// A leaf that works in the worktree `tree`, cut from `cwd`'s repo.
fn tree_leaf(cwd: &Path, id: &str, prompt: &str, tree: &str) -> Value {
    let mut t = leaf(cwd, id, prompt);
    t["worktreeName"] = json!(tree);
    t["originalCwd"] = t["cwd"].clone();
    t
}

/// Stop the run once the provider has been called `n` times in all.
fn stop_after_calls(dir: &Path, n: usize) -> tokio::task::JoinHandle<()> {
    let (log, run_dir) = (dir.join("calls.jsonl"), dir.join("run"));
    tokio::spawn(async move {
        while rows(&log).len() < n {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        write_stop(&run_dir, "test").unwrap();
    })
}

#[tokio::test]
async fn fan_out_children_show_and_only_unfinished_ones_run_again() {
    let (dir, shim) = scratch("sched-fan-out", &json!({ "beta": ["fail"] }));
    let list = seed_list(&dir, &json!(["ALPHA one", "BETA two"]));
    let mut each = leaf(&dir, "each", "{{item}}");
    each["forEach"] = json!({ "from": "list" });
    let tasks = json!([list, each, { "id": "tally", "after": ["each"], "compute": "true" }]);
    let io = Io::live();

    run(&dir, &shim, &tasks, &io, false, &[]).await;
    let first = shown(&dir);
    assert_eq!(row(&first, "each[0]").state, "ok");
    assert_eq!(row(&first, "each[1]").state, "failed");
    assert_eq!(row(&first, "each[0]").provider.as_deref(), Some("codex"));
    assert_ne!(settled_code(&first), 0);

    run(&dir, &shim, &tasks, &io, false, &[]).await;
    let betas: Vec<bool> = calls(&dir).iter().map(|c| c["beta"] == true).collect();
    assert_eq!(betas.len(), 3, "the finished child ran again");
    assert!(betas[2]);
    let second = shown(&dir);
    assert_eq!(row(&second, "each[0]").state, "skipped");
    assert_eq!(row(&second, "each").state, "ok");
    assert_eq!(row(&second, "tally").state, "ok", "a finished compute step must not read as pending");
    assert_eq!(settled_code(&second), 0, "a clean fan-out must settle clean");

    run(&dir, &shim, &tasks, &io, false, &["each".to_string()]).await;
    assert_eq!(calls(&dir).len(), 5, "--redo of the parent runs every child");
    let _ = fs::remove_dir_all(&dir);
}

/// `list` is edited and finishes; two edited leaves hold both seats, so its dependent never starts.
#[tokio::test]
async fn a_result_built_on_replaced_input_is_never_reused_after_a_stop() {
    for in_child_plan in [false, true] {
        let (dir, shim) = scratch("sched-stale", &json!({ "beta": ["ok", "ok", "hang", "hang"] }));
        let plan = |edit: &str| {
            let mut dependent = leaf(&dir, "last", "ALPHA last");
            dependent["after"] = json!(["list"]);
            let mut tasks = json!([
                leaf(&dir, "list", &format!("ALPHA list {edit}")),
                leaf(&dir, "hold-1", &format!("BETA {edit}")),
                leaf(&dir, "hold-2", &format!("BETA {edit}")),
                dependent,
            ]);
            if !in_child_plan {
                return tasks;
            }
            for t in tasks.as_array_mut().unwrap() {
                if t["after"].is_null() {
                    t["after"] = json!([]);
                }
            }
            json!([{ "id": "node", "after": [], "childPlan": { "tasks": tasks } }])
        };
        let io = Io::live();
        run(&dir, &shim, &plan("v1"), &io, false, &[]).await;
        assert_eq!(calls(&dir).len(), 4);

        let stopper = stop_after_calls(&dir, 7);
        run(&dir, &shim, &plan("v2"), &io, false, &[]).await;
        stopper.await.unwrap();
        let kept = if in_child_plan { "node~last" } else { "last" };
        assert_eq!(result(&dir, kept)["ok"], true, "the earlier output is kept");

        run(&dir, &shim, &plan("v2"), &io, false, &[]).await;
        let alphas: Vec<Value> = calls(&dir).into_iter().filter(|c| c["beta"] == false).collect();
        assert_eq!(alphas.len(), 4, "in_child_plan={in_child_plan}: `last` must run on the new list, once");
        let args = alphas[3]["args"].as_array().unwrap();
        assert!(!args.contains(&json!("resume")), "`last` must not continue the session that answered the old list");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn a_forced_or_redone_leaf_the_stop_left_waiting_still_runs_next_time() {
    for force in [true, false] {
        let (dir, shim) = scratch("sched-stale-asked", &json!({ "beta": ["ok", "ok", "hang", "hang"] }));
        let tasks = json!([leaf(&dir, "one", "BETA"), leaf(&dir, "two", "BETA"), leaf(&dir, "waiting", "ALPHA")]);
        let io = Io::live();
        run(&dir, &shim, &tasks, &io, false, &[]).await;
        let stopper = stop_after_calls(&dir, 5);
        let redo = if force { vec![] } else { ["one", "two", "waiting"].map(String::from).to_vec() };
        run(&dir, &shim, &tasks, &io, force, &redo).await;
        stopper.await.unwrap();
        run(&dir, &shim, &tasks, &io, false, &[]).await;
        let waited = calls(&dir).iter().filter(|c| c["beta"] == false).count();
        assert_eq!(waited, 2, "force={force}: the leaf that never got a seat was passed off as done");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn fan_out_children_run_again_when_what_they_read_was_replaced() {
    let (dir, shim) = scratch("sched-stale-children", &json!({}));
    let list = seed_list(&dir, &json!(["ALPHA one", "ALPHA two"]));
    let mut each = leaf(&dir, "each", "{{item}} {{result:notes}}");
    each["forEach"] = json!({ "from": "list" });
    each["after"] = json!(["list", "notes"]);
    let tasks = json!([list, leaf(&dir, "notes", "ALPHA notes"), each]);
    let io = Io::live();
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert_eq!(calls(&dir).len(), 3);
    run(&dir, &shim, &tasks, &io, false, &["notes".to_string()]).await;
    assert_eq!(calls(&dir).len(), 6, "same items, but the notes they quote are new");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn child_plan_leaves_show_and_a_dependent_of_a_rerun_child_runs_again() {
    let (dir, shim) = scratch("sched-child-plan", &json!({}));
    let child = |c: &str, deps: Value| {
        let mut t = leaf(&dir, c, &format!("ALPHA {c}"));
        t["after"] = deps;
        t
    };
    let node = |mid: &str| {
        let mut middle = child("mid", json!(["top"]));
        middle["prompt"] = json!(mid);
        json!([{ "id": "node", "after": [], "childPlan": { "tasks": [
            child("top", json!([])), middle, child("end", json!(["mid"])), child("side", json!(["top"])),
        ] } }])
    };
    let io = Io::live();
    run(&dir, &shim, &node("ALPHA mid"), &io, false, &[]).await;
    let first = shown(&dir);
    for id in ["node~top", "node~mid", "node~end", "node~side"] {
        assert_eq!(row(&first, id).model, "gpt-6-luna");
    }
    assert_eq!(calls(&dir).len(), 4);

    // An edited `mid` runs again, so `end` must too; `top` and `side` keep their results.
    run(&dir, &shim, &node("ALPHA mid, edited"), &io, false, &[]).await;
    assert_eq!(calls(&dir).len(), 6);
    let second = shown(&dir);
    assert_eq!(row(&second, "node~top").state, "skipped");
    assert_eq!(row(&second, "node~end").state, "ok");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn retries_and_a_fallback_model_reach_the_status_view() {
    let (dir, shim) = scratch("sched-live-rows", &json!({ "beta": ["rate", "quota"] }));
    let mut beta = leaf(&dir, "beta", "BETA");
    beta["fallbackModel"] = json!("gpt-6-sol");
    run(&dir, &shim, &json!([beta]), &Io::live(), false, &[]).await;

    let log = rows(&dir.join("run/run.log"));
    let states: Vec<&str> = log.iter().filter(|r| r["id"] == "beta").filter_map(|r| r["state"].as_str()).collect();
    assert_eq!(states, ["running", "retrying", "running", "ok"]);
    assert!(log.iter().any(|r| r["activity"] == "retry 1/2 in 0s"));
    assert_eq!(row(&shown(&dir), "beta").model, "gpt-6-sol");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn force_resets_a_tree_at_its_first_use_and_never_again() {
    let (dir, shim) = scratch("sched-force-tree", &json!({ "alpha": ["leave-fail", "leave-committed"] }));
    let repo = dir.join("repo");
    init_repo(&repo);
    let mut beta = tree_leaf(&repo, "beta", "BETA", "shared");
    beta["after"] = json!(["alpha"]);
    let tasks = json!([tree_leaf(&repo, "alpha", "ALPHA", "shared"), beta]);
    let io = Io::live();
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    run(&dir, &shim, &tasks, &io, true, &[]).await;

    let seen: Vec<(bool, bool)> =
        calls(&dir).iter().map(|c| (c["beta"] == true, c["sawLeftover"] == true)).collect();
    assert_eq!(
        seen,
        [(false, false), (false, false), (true, true)],
        "a forced run must drop the old attempt's files, then keep what this run's leaves pass on"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn force_keeps_what_an_integrate_step_just_merged() {
    let (dir, shim) = scratch("sched-force-integrate", &json!({ "alpha": ["leave-committed"] }));
    let repo = dir.join("repo");
    init_repo(&repo);
    let into = format!("merged-{}", std::process::id());
    let mut beta = tree_leaf(&repo, "beta", "BETA", &into);
    beta["after"] = json!(["join"]);
    let mut join = json!({ "id": "join", "after": ["alpha"], "integrate": { "from": ["alpha"], "into": into } });
    join["originalCwd"] = beta["originalCwd"].clone();
    join["cwd"] = beta["cwd"].clone();
    let tasks = json!([tree_leaf(&repo, "alpha", "ALPHA", "work"), join, beta]);
    run(&dir, &shim, &tasks, &Io::live(), true, &[]).await;
    for step in ["join", "beta"] {
        assert_eq!(result(&dir, step)["ok"], true, "{step}: {}", result(&dir, step)["output"]);
    }
    let last = calls(&dir).pop().unwrap();
    assert_eq!((last["beta"] == true, last["sawLeftover"] == true), (true, true), "the merge was wiped");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_starts_in_its_subfolder_and_may_write_across_its_tree() {
    let (dir, shim) = scratch("sched-subfolder", &json!({ "alpha": ["leave-fail"] }));
    let repo = dir.join("repo");
    init_repo(&repo);
    let mut t = tree_leaf(&repo.join("sub"), "alpha", "ALPHA", "mine");
    t["checkoutToplevel"] = json!(git(&repo, &["rev-parse", "--show-toplevel"]));
    t["allowedTools"] = json!("Read,Edit,Write");
    run(&dir, &shim, &json!([t]), &Io::live(), false, &[]).await;

    let done = result(&dir, "alpha");
    let tree = PathBuf::from(done["worktree"].as_str().expect("a kept tree"));
    assert!(tree.join("sub/left.txt").is_file(), "the leaf worked in {}", calls(&dir)[0]["cwd"]);
    let args = calls(&dir)[0]["args"].clone();
    let args: Vec<&str> = args.as_array().unwrap().iter().filter_map(Value::as_str).collect();
    let same = |a: &str| swarm::roots::compare_key(Path::new(a)) == swarm::roots::compare_key(&tree);
    assert!(args.windows(2).any(|w| w[0] == "--add-dir" && same(w[1])), "tree not writable: {args:?}");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn blocked_and_stopped_leaves_keep_their_earlier_result() {
    let (dir, shim) = scratch("sched-keep-result", &json!({ "alpha": ["ok", "fail", "hang", "hang"], "beta": ["fail"] }));
    let plan = |alpha: &str| {
        let mut beta = leaf(&dir, "beta", "BETA");
        beta["after"] = json!(["alpha"]);
        json!([leaf(&dir, "alpha", alpha), beta])
    };
    let io = Io::live();
    run(&dir, &shim, &plan("ALPHA"), &io, false, &[]).await;
    let before = result(&dir, "beta");
    assert_eq!(before["sessionId"], "b-1");

    run(&dir, &shim, &plan("ALPHA, edited"), &io, false, &[]).await;
    assert_eq!(unmarked(&dir, "beta"), before, "blocked");
    assert_eq!(row(&shown(&dir), "beta").state, "blocked");

    let (log, run_dir) = (dir.join("calls.jsonl"), dir.join("run"));
    let stopper = tokio::spawn(async move {
        while rows(&log).len() < 5 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        write_stop(&run_dir, "test").unwrap();
    });
    // Two hanging leaves fill both seats, so `beta` is still waiting when the stop lands.
    let tasks = json!([leaf(&dir, "alpha", "ALPHA"), leaf(&dir, "other", "ALPHA"), leaf(&dir, "beta", "BETA")]);
    let stopped = run(&dir, &shim, &tasks, &io, false, &[]);
    tokio::time::timeout(Duration::from_secs(30), stopped).await.expect("the run must stop");
    stopper.await.unwrap();
    assert_eq!(unmarked(&dir, "beta"), before, "stopped");
    assert_eq!(row(&shown(&dir), "beta").state, "failed:stopped");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_leaf_below_a_skipped_step_resumes() {
    let (dir, shim) = scratch("sched-when-resume", &json!({ "beta": ["fail"] }));
    let mut last = leaf(&dir, "last", "BETA");
    last["after"] = json!(["extra"]);
    let tasks = json!([
        { "id": "list", "compute": "true" },
        { "id": "extra", "after": ["list"], "when": { "from": "list", "expr": "value == false" }, "compute": "true" },
        last,
    ]);
    let io = Io::live();
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    run(&dir, &shim, &tasks, &io, false, &[]).await;
    assert_eq!(beta_resumes(&dir), [None, Some("b-1".to_string())]);
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_guard_inside_an_expansion_leaves_its_siblings_alone() {
    let (dir, shim) = scratch("sched-when-siblings", &json!({ "beta": ["fail", "ok", "fail", "ok"] }));
    let list = seed_list(&dir, &json!(["ALPHA one", "BETA two"]));
    let mut each = leaf(&dir, "each", "{{item}}");
    each["forEach"] = json!({ "from": "list" });
    each["after"] = json!(["list"]);
    each["when"] = json!({ "from": "list", "expr": "length(value) == 2" });
    let (top, mut guarded) = (leaf(&dir, "top", "ALPHA top"), leaf(&dir, "guarded", "BETA guarded"));
    guarded["after"] = json!(["top"]);
    guarded["when"] = json!({ "from": "top", "expr": "true" });
    let node = json!({ "id": "node", "after": ["each"], "childPlan": { "tasks": [top, guarded] } });
    let tasks = json!([list, each, node]);
    let io = Io::live();
    for _ in 0..3 {
        run(&dir, &shim, &tasks, &io, false, &[]).await;
    }
    let (first, third) = (Some("b-1".to_string()), Some("b-3".to_string()));
    assert_eq!(beta_resumes(&dir), [None, first, None, third], "an interrupted child started cold");
    assert_eq!(calls(&dir).iter().filter(|c| c["beta"] == false).count(), 2, "a finished child ran again");
    for id in ["each[0]", "node~top"] {
        assert!(result(&dir, id).get("stale").is_none(), "{id} was marked out of date by its sibling");
    }
    let _ = fs::remove_dir_all(&dir);
}
