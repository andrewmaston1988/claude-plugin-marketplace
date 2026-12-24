//! Leaves that share one worktree: which is commit-checked, collected and reported.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{call_with_prompt, dispatched_text, leaf, repo_with_commit, run, task_row, write_shim};

fn shared_leaf(dir: &Path, repo: &Path, id: &str, after: &[&str]) -> Value {
    let mut t = leaf(dir, id, &format!("ALPHA {id}"));
    t["cwd"] = json!(repo.to_string_lossy().replace('\\', "/"));
    t["worktreeName"] = json!("shared");
    t["after"] = json!(after);
    t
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
async fn a_shared_tree_is_still_reported_when_its_last_leaf_never_ran() {
    for (label, last_skipped) in [("skipped", true), ("blocked", false)] {
        let dir = swarm::temp_dir::swarm_temp_dir("loop-tree-reported").unwrap();
        let repo = repo_with_commit(&dir);
        let second = if last_skipped { "ok" } else { "fail" };
        let shim = write_shim(&dir, &json!({ "alpha": ["leave-committed", second, second, second, second] }));
        let mut gate = leaf(&dir, "gate", "ALPHA gate");
        gate["after"] = json!(["first"]);
        let mut last = shared_leaf(&dir, &repo, "last", &["first", "gate"]);
        if last_skipped {
            last["when"] = json!({ "from": "gate", "expr": "value == 'never'" });
        }
        let tasks = json!([shared_leaf(&dir, &repo, "first", &[]), gate, last]);
        let out = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;

        assert_eq!(task_row(&out.summary, "last")["state"], label);
        let kept = out.summary["worktreesKept"].as_array().unwrap();
        assert_eq!(kept.len(), 1, "{label}: the tree holding the first leaf's commit is reported");
        assert_eq!(kept[0]["branch"], "swarm/shared");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[tokio::test]
async fn a_leaf_before_an_integrate_into_its_own_tree_is_still_commit_checked() {
    let dir = swarm::temp_dir::swarm_temp_dir("loop-integrate-own-tree").unwrap();
    let repo = repo_with_commit(&dir);
    let shim = write_shim(&dir, &json!({ "alpha": ["leave", "leave"] }));
    let at = repo.to_string_lossy().replace('\\', "/");
    let tasks = json!([
        shared_leaf(&dir, &repo, "one", &[]),
        { "id": "merge", "cwd": at, "originalCwd": at, "after": ["one"], "integrate": { "into": "shared", "from": ["one"] } },
    ]);
    let out = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;
    assert_eq!(task_row(&out.summary, "one")["errorCode"], "UNCOMMITTED_WORK");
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

#[tokio::test]
async fn an_integrate_tree_cleared_away_unchanged_is_not_reported_as_kept() {
    let dir = swarm::temp_dir::swarm_temp_dir("trees-cleared").unwrap();
    let shim = write_shim(&dir, &json!({}));
    let repo = repo_with_commit(&dir);
    let cwd = repo.to_string_lossy().replace('\\', "/");
    let seed = json!({ "id": "seed", "after": ["first"], "cwd": cwd, "originalCwd": cwd,
                       "integrate": { "from": ["first"], "into": "joined" } });
    let mut last = codex_shim::tree_leaf(&repo, "last", "ALPHA", "joined");
    last["after"] = json!(["seed"]);
    let first = codex_shim::tree_leaf(&repo, "first", "ALPHA", "first-tree");
    let out = run(&dir, &shim, &json!([first, seed, last]), &swarm::io::Io::live(), false, &[]).await;
    assert!(out.ok, "{}", out.summary);
    let tree = codex_shim::result(&dir, "seed")["worktree"].as_str().map(PathBuf::from).expect("a seeded tree");
    assert!(!tree.exists(), "the unchanged tree should be gone");
    assert_eq!(out.summary["worktreesKept"], json!([]));
    let _ = fs::remove_dir_all(&dir);
}
