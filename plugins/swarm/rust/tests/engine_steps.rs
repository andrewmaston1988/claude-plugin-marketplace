//! How the agentless steps resolve their inputs, name their branches and guard their leaves.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use swarm::git::RepoLookup;
use swarm::governance::GovernanceIo;
use swarm::io::Io;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::scheduler::{RunPlanOptions, RunPlanSummary, run_plan};

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, write_shim};

fn scratch(name: &str, script: &Value) -> (PathBuf, PathBuf) {
    let dir = swarm::temp_dir::swarm_temp_dir(name).unwrap();
    let shim = write_shim(&dir, script);
    (dir, shim)
}

fn config(dir: &Path, shim: &Path) -> Value {
    let root = dir.to_string_lossy().replace('\\', "/");
    json!({
        "concurrency": 2,
        "valveFreeMemMb": 512,
        "retry": { "backoffMs": 0 },
        "allowedRoots": [root],
        "providers": { "codex": { "enabled": true, "path": shim.to_string_lossy(), "allowedRoots": [root] } }
    })
}

async fn run_in(
    dir: &Path,
    shim: &Path,
    results: &Path,
    tasks: &Value,
    force: bool,
    redo: &[String],
) -> RunPlanSummary {
    static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
    let gov = GovernanceIo {
        home: dir.join("home"),
        tree_roots: vec![],
        repo_lookup: &LOOKUP,
        retry_delay_ms: 0,
    };
    let io = Io::live();
    let cfg = config(dir, shim);
    let claim = claim_engine(results, 15_000, "run").unwrap();
    let plan = json!({ "goal": "steps", "concurrency": 2, "tasks": tasks });
    let opts = RunPlanOptions {
        plugin_root: dir,
        results_dir: results,
        dispatch_cwd: dir,
        force,
        redo,
        skip_reclaim: true,
        io: &io,
        governance_io: &gov,
    };
    let out = run_plan(&plan, &cfg, &opts).await.unwrap();
    release_engine(&claim);
    out
}

fn result(results: &Path, id: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(results.join("results").join(format!("{id}.json"))).unwrap())
        .unwrap()
}

fn prompt_of(call: &Value) -> String {
    call["args"]
        .as_array()
        .unwrap()
        .last()
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn git(repo: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(args).current_dir(repo).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn init_repo(repo: &Path) -> String {
    fs::create_dir_all(repo.join("sub")).unwrap();
    fs::write(repo.join("sub/seed.txt"), "seed\n").unwrap();
    git(repo, &["init", "-q"]);
    git(repo, &["add", "."]);
    git(repo, &["config", "user.name", "t"]);
    git(repo, &["config", "user.email", "t@t"]);
    git(repo, &["commit", "-qm", "seed"]);
    git(repo, &["rev-parse", "HEAD"])
}

/// A leaf that works in the worktree `tree`, cut from `repo`.
fn tree_leaf(repo: &Path, id: &str, prompt: &str, tree: &str) -> Value {
    let mut t = leaf(repo, id, prompt);
    t["worktreeName"] = json!(tree);
    t["originalCwd"] = t["cwd"].clone();
    t
}

fn integrate(repo: &Path, id: &str, into: &str, from: &[&str]) -> Value {
    let mut t = json!({
        "id": id,
        "after": from,
        "integrate": { "from": from, "into": into },
    });
    t["originalCwd"] = json!(repo.to_string_lossy().replace('\\', "/"));
    t["cwd"] = t["originalCwd"].clone();
    t
}

/// A settled `list` step whose output is `items`, written into `results`.
fn seed_list(results: &Path, items: &Value) -> Value {
    let docs = results.join("results");
    fs::create_dir_all(&docs).unwrap();
    let done = json!({ "id": "list", "ok": true, "state": "ok", "output": items.to_string(), "outputJson": items });
    fs::write(docs.join("list.json"), done.to_string()).unwrap();
    json!({ "id": "list", "compute": "true" })
}

#[tokio::test]
async fn integrate_skips_a_source_with_no_commits_and_expands_a_fan_out_parent() {
    // ALPHA calls in order: the empty leaf, the plain writer, then the two clones.
    let (dir, shim) = scratch(
        "steps-a4",
        &json!({ "alpha": ["ok", "leave-committed", "leave-committed", "leave-committed"] }),
    );
    let repo = dir.join("repo");
    init_repo(&repo);
    let results = dir.join("run");
    let list = seed_list(&results, &json!(["one", "two"]));

    let empty = tree_leaf(&repo, "empty", "ALPHA empty", "empty-tree");
    let mut work = tree_leaf(&repo, "work", "ALPHA work", "work-tree");
    work["after"] = json!(["empty"]);
    let mut each = tree_leaf(&repo, "each", "ALPHA {{item}}", "each-tree");
    each["after"] = json!(["work"]);
    each["forEach"] = json!({ "from": "list" });
    let join = integrate(&repo, "join", "merged", &["empty", "work", "each"]);
    let tasks = json!([list, empty, work, each, join]);

    run_in(&dir, &shim, &results, &tasks, false, &[]).await;

    assert!(result(&results, "empty").get("branch").is_none(), "the no-commit leaf kept no branch");
    let joined = result(&results, "join");
    assert_eq!(joined["ok"], true, "{joined}");
    let merged: Vec<&str> = joined["outputJson"]["merged"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(merged.len(), 3, "the writer and both clones: {merged:?}");
    assert!(!merged.contains(&"empty"), "the task id was merged as a branch: {merged:?}");
    assert!(!merged.contains(&"each"), "the fan-out parent was merged as a branch: {merged:?}");
    let tree = PathBuf::from(joined["worktree"].as_str().expect("a kept integrate tree"));
    assert!(tree.join("left.txt").is_file(), "the merged work is missing from the tree");
    let _ = fs::remove_dir_all(&dir);
}
