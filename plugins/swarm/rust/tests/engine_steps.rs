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

/// Write a settled result for `task` carrying `branch`, so a run reuses it without a launch.
fn seed_result(results: &Path, task: &Value, branch: &str) {
    let docs = results.join("results");
    fs::create_dir_all(&docs).unwrap();
    let id = task["id"].as_str().unwrap();
    let done = json!({
        "id": id,
        "ok": true,
        "state": "ok",
        "output": "x",
        "branch": branch,
        "key": swarm::task_key::task_key(task),
    });
    fs::write(docs.join(format!("{id}.json")), done.to_string()).unwrap();
}

fn branch_with(repo: &Path, base_branch: &str, branch: &str, base: &str, edit: impl FnOnce(&Path)) {
    git(repo, &["checkout", "-q", "-B", branch, base]);
    edit(repo);
    git(repo, &["add", "."]);
    git(repo, &["commit", "-qm", branch]);
    git(repo, &["checkout", "-q", base_branch]);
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

#[tokio::test]
async fn a_merge_conflict_leaves_the_step_ok_naming_the_paths_and_what_is_still_to_merge() {
    let (dir, shim) = scratch("steps-a5", &json!({}));
    let repo = dir.join("repo");
    let base = init_repo(&repo);
    let base_branch = git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]);
    branch_with(&repo, &base_branch, "swarm/a", &base, |r| {
        fs::write(r.join("sub/seed.txt"), "from A\n").unwrap();
    });
    branch_with(&repo, &base_branch, "swarm/b", &base, |r| {
        fs::write(r.join("sub/seed.txt"), "from B\n").unwrap();
    });
    branch_with(&repo, &base_branch, "swarm/c", &base, |r| {
        fs::write(r.join("c.txt"), "from C\n").unwrap();
    });

    let results = dir.join("run");
    let (a, b, c) = (leaf(&repo, "a", "ALPHA a"), leaf(&repo, "b", "ALPHA b"), leaf(&repo, "c", "ALPHA c"));
    for (task, branch) in [(&a, "swarm/a"), (&b, "swarm/b"), (&c, "swarm/c")] {
        seed_result(&results, task, branch);
    }
    let mut fix = leaf(&repo, "fix", "BETA fix");
    fix["after"] = json!(["join"]);
    let join = integrate(&repo, "join", "merged", &["a", "b", "c"]);
    run_in(&dir, &shim, &results, &json!([a, b, c, join, fix]), false, &[]).await;

    let joined = result(&results, "join");
    assert_eq!(joined["ok"], true, "a conflict must not fail the step: {joined}");
    let text = joined["output"].as_str().unwrap();
    assert!(text.contains("conflict on swarm/b"), "names the conflicted branch: {text}");
    assert!(text.contains("sub/seed.txt"), "names the conflicted paths: {text}");
    assert!(text.contains("still to merge") && text.contains("swarm/c"), "names the pending merge: {text}");
    assert_eq!(joined["outputJson"]["conflict"]["branch"], "swarm/b");
    assert_eq!(joined["outputJson"]["pending"], json!(["swarm/c"]));
    assert!(joined["outputJson"]["conflicts"][0].as_str().unwrap().contains("sub/seed.txt"));
    assert!(calls(&dir).iter().any(|c| c["beta"] == true), "the resolving leaf never ran");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn two_runs_of_one_manifest_integrate_on_their_own_branches() {
    let (dir, shim) = scratch("steps-a6", &json!({ "alpha": ["leave-committed", "leave-committed"] }));
    let repo = dir.join("repo");
    init_repo(&repo);
    let plan = |results: &Path| {
        let scope = swarm::paths::run_scope_key(results);
        let mut alpha = tree_leaf(&repo, "alpha", "ALPHA alpha", "work");
        alpha["branchScope"] = json!(scope);
        let mut join = integrate(&repo, "join", "feat", &["alpha"]);
        join["worktreeName"] = json!("feat");
        join["branchScope"] = json!(swarm::paths::run_scope_key(results));
        json!([alpha, join])
    };
    let (first_run, second_run) = (dir.join("run-one"), dir.join("run-two"));
    run_in(&dir, &shim, &first_run, &plan(&first_run), false, &[]).await;
    run_in(&dir, &shim, &second_run, &plan(&second_run), false, &[]).await;

    let first = result(&first_run, "join");
    let second = result(&second_run, "join");
    let (b1, b2) = (
        first["branch"].as_str().unwrap_or_else(|| panic!("first join: {first}")),
        second["branch"].as_str().unwrap_or_else(|| panic!("second join: {second}")),
    );
    assert_ne!(b1, b2, "two runs integrated onto one branch");
    let ancestor = Command::new("git")
        .args(["merge-base", "--is-ancestor", b1, b2])
        .current_dir(&repo)
        .status()
        .unwrap();
    assert!(!ancestor.success(), "{b2} still holds the first run's commits");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn for_each_replaces_item_fields_and_keeps_item_text_literal() {
    let (dir, shim) = scratch("steps-a7", &json!({}));
    let results = dir.join("run");
    let list = seed_list(
        &results,
        &json!([{ "file": "a.txt" }, "keep {{result:notes}} literal"]),
    );
    let mut each = leaf(&dir, "each", "file={{item.file}} raw={{item}}");
    each["forEach"] = json!({ "from": "list" });
    let tasks = json!([list, leaf(&dir, "notes", "ALPHA notes"), each]);
    run_in(&dir, &shim, &results, &tasks, false, &[]).await;

    let prompts: Vec<String> = calls(&dir)
        .iter()
        .filter(|c| c["beta"] == false)
        .map(prompt_of)
        .filter(|p| p.starts_with("file="))
        .collect();
    assert_eq!(prompts.len(), 2, "both clones launched");
    assert!(
        prompts.iter().any(|p| p.contains("file=a.txt")),
        "{{item.file}} was not replaced: {prompts:?}"
    );
    assert!(
        prompts.iter().any(|p| p.contains("raw=keep {{result:notes}} literal")),
        "item text was expanded as a template: {prompts:?}"
    );
    assert!(
        !prompts.iter().any(|p| p.contains("worked")),
        "the item's template text expanded to another result: {prompts:?}"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn a_when_over_text_fails_with_the_teaching_error() {
    let deps = std::collections::HashMap::from([(
        "list".to_string(),
        json!({ "output": "yes", "outputJson": "yes" }),
    )]);
    let task = json!({ "when": { "from": "list", "expr": "value" } });
    let err = swarm::scheduler::steps::eval_when(&task, &deps).expect_err("text is not true/false");
    assert!(err.contains("must yield true/false"), "{err}");

    let guarded = json!({ "when": { "from": "list", "expr": "length(value) > 0" } });
    assert_eq!(swarm::scheduler::steps::eval_when(&guarded, &deps).unwrap(), true);
}

#[test]
fn a_child_plan_remaps_must_read_to_a_siblings_result() {
    use swarm::coverage::ReadSpan;

    let dir = swarm::temp_dir::swarm_temp_dir("steps-a10").unwrap();
    let results = dir.join("run");
    let docs = results.join("results");
    fs::create_dir_all(&docs).unwrap();
    fs::write(docs.join("node~a.json"), "line one\nline two\n").unwrap();

    let node = json!({
        "id": "node",
        "after": [],
        "childPlan": { "tasks": [
            { "id": "a", "prompt": "ALPHA a", "after": [] },
            { "id": "b", "prompt": "read {{resultPath:a}}", "after": ["a"],
              "mustRead": ["{{resultPath:a}}", { "path": "{{resultPath:a}}", "lines": [[1, 2]] }] }
        ]}
    });
    let (_, children) = swarm::scheduler::for_each::expand_child_plan(&node).unwrap();
    let b = children.iter().find(|c| c["id"] == "node~b").expect("the spliced child");
    assert_eq!(b["mustRead"][0], "{{resultPath:node~a}}");
    assert_eq!(b["mustRead"][1]["path"], "{{resultPath:node~a}}");

    let deps = std::collections::HashMap::from([("node~a".to_string(), json!({ "output": "x" }))]);
    let resolved = swarm::scheduler::reask::substitute_templates(
        b["mustRead"][0].as_str().unwrap(),
        &deps,
        Some(&results),
        4_000,
    )
    .text;
    assert_eq!(
        Path::new(&resolved),
        swarm::results::store::result_path(&results, "node~a"),
        "the sibling's result was not found"
    );
    let spans = [ReadSpan { path: resolved.clone(), start: 1, end: None }];
    let cov = swarm::coverage::compute_coverage_opt(&[json!(resolved)], Some(&spans), &results);
    assert_eq!(cov.missed_items, 0, "{:?}", cov.missed);
    assert_eq!(cov.required, 1, "the read was not credited");
    let _ = fs::remove_dir_all(&dir);
}

fn plan_two_runs(repo: &Path, script_alpha: &Value) -> Value {
    let _ = script_alpha;
    let mut alpha = tree_leaf(repo, "alpha", "ALPHA alpha", "work");
    alpha["after"] = json!([]);
    let join = integrate(repo, "join", "feat", &["alpha"]);
    json!([alpha, join])
}

#[tokio::test]
async fn force_rebuilds_an_integrate_tree_without_its_old_merges() {
    let (dir, shim) = scratch(
        "steps-d2-reset",
        &json!({ "alpha": ["leave-committed", "leave-committed"] }),
    );
    let repo = dir.join("repo");
    init_repo(&repo);
    let results = dir.join("run");
    let tasks = plan_two_runs(&repo, &json!(null));
    run_in(&dir, &shim, &results, &tasks, false, &[]).await;

    let joined = result(&results, "join");
    let tree = PathBuf::from(joined["worktree"].as_str().expect("a kept integrate tree"));
    fs::write(tree.join("earlier.txt"), "old merge\n").unwrap();
    git(&tree, &["add", "earlier.txt"]);
    git(&tree, &["commit", "-qm", "earlier"]);

    run_in(&dir, &shim, &results, &tasks, true, &[]).await;
    let again = result(&results, "join");
    assert_eq!(again["ok"], true, "{again}");
    assert!(
        !tree.join("earlier.txt").exists(),
        "--force kept the earlier run's merge in {}",
        tree.display()
    );
    assert!(tree.join("left.txt").is_file(), "the forced run's merge is missing");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn force_still_refuses_an_integrate_tree_left_mid_merge() {
    let (dir, shim) = scratch(
        "steps-d2-merge",
        &json!({ "alpha": ["leave-committed", "leave-committed"] }),
    );
    let repo = dir.join("repo");
    let base = init_repo(&repo);
    let base_branch = git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]);
    let results = dir.join("run");
    let tasks = plan_two_runs(&repo, &json!(null));
    run_in(&dir, &shim, &results, &tasks, false, &[]).await;

    let joined = result(&results, "join");
    let tree = PathBuf::from(joined["worktree"].as_str().expect("a kept integrate tree"));
    fs::write(tree.join("sub/seed.txt"), "ours\n").unwrap();
    git(&tree, &["add", "sub/seed.txt"]);
    git(&tree, &["commit", "-qm", "ours"]);
    git(&repo, &["checkout", "-q", "-B", "theirs", &base]);
    fs::write(repo.join("sub/seed.txt"), "theirs\n").unwrap();
    git(&repo, &["add", "sub/seed.txt"]);
    git(&repo, &["commit", "-qm", "theirs"]);
    git(&repo, &["checkout", "-q", &base_branch]);
    let merge = Command::new("git")
        .args(["merge", "theirs"])
        .current_dir(&tree)
        .output()
        .unwrap();
    assert!(!merge.status.success(), "the setup merge was supposed to conflict");
    git(&tree, &["rev-parse", "--verify", "-q", "MERGE_HEAD"]);

    run_in(&dir, &shim, &results, &tasks, true, &[]).await;
    let again = result(&results, "join");
    assert_eq!(again["ok"], false, "a mid-merge tree was reset: {again}");
    assert!(
        again["output"].as_str().unwrap().contains("MERGE_HEAD"),
        "the refusal does not name the unfinished merge: {again}"
    );
    git(&tree, &["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
    let _ = fs::remove_dir_all(&dir);
}
