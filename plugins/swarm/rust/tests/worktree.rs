use serde_json::json;
use std::fs;
use std::path::Path;
use std::process::Command;

use swarm::reclaim::reclaim_tree;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::run_bases::{base_for, capture_bases};
use swarm::worktree::{
    branch_name_for, collect, integrate, is_registered_worktree, prepare_isolation, repo_head,
    sanitise_ref,
};

fn git_ok(dir: &Path, args: &[&str]) {
    let st = Command::new("git")
        .args(args)
        .current_dir(dir)
        .status()
        .unwrap();
    assert!(st.success(), "git {args:?} failed in {}", dir.display());
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).unwrap();
    git_ok(dir, &["init", "-q"]);
    git_ok(dir, &["config", "user.email", "test@example.com"]);
    git_ok(dir, &["config", "user.name", "Swarm Test"]);
    fs::write(dir.join(".gitignore"), "target/\n").unwrap();
    fs::write(dir.join("README.md"), "hello\n").unwrap();
    git_ok(dir, &["add", "."]);
    git_ok(dir, &["commit", "-q", "-m", "init"]);
}

#[test]
fn worktree_prepare_collect_integrate_and_reclaim_on_real_git() {
    let root = swarm::temp_dir::swarm_temp_dir("wt-int").unwrap();
    let repo = root.join("repo");
    let run_dir = root.join("run");
    init_repo(&repo);
    let base = repo_head(&repo).unwrap();

    assert_eq!(sanitise_ref("parent~child..1"), "parent-child-1");
    assert_eq!(
        branch_name_for(&json!({ "id": "a", "worktreeName": "w1", "branchScope": "s1" }), &json!({})),
        "swarm/s1/w1"
    );

    let claim = claim_engine(&run_dir, 15_000, "run").unwrap();
    let tasks = vec![json!({
        "id": "w1",
        "worktreeName": "w1",
        "cwd": repo.to_string_lossy().to_string(),
        "originalCwd": repo.to_string_lossy().to_string()
    })];
    let bases = capture_bases(&tasks, &run_dir, &repo, false).unwrap();
    assert_eq!(base_for(&bases, &repo, Some(&run_dir)).unwrap().as_deref(), Some(base.as_str()));

    // Clean tree with no commits is removed on collect
    let t_clean = root.join("trees").join("clean");
    let prep = prepare_isolation(&repo, &t_clean, "swarm/clean", &base, false).unwrap();
    assert!(!prep.reused);
    assert!(is_registered_worktree(&t_clean, &repo));
    let out_clean = collect(&repo, &t_clean, "swarm/clean", &base, false).unwrap();
    assert!(!out_clean.kept);
    assert!(!t_clean.exists());

    // Tree with a commit is kept, and reclaim_tree removes ignored target/ while preserving tracked files
    let t_a = root.join("trees").join("a");
    prepare_isolation(&repo, &t_a, "swarm/a", &base, false).unwrap();
    fs::write(t_a.join("a.txt"), "from a\n").unwrap();
    git_ok(&t_a, &["add", "a.txt"]);
    git_ok(&t_a, &["commit", "-q", "-m", "add a"]);
    fs::create_dir_all(t_a.join("target")).unwrap();
    fs::write(t_a.join("target").join("junk.bin"), "0123456789").unwrap();

    let rec = reclaim_tree(&t_a, &["target".to_string()]).unwrap();
    assert_eq!(rec.removed.len(), 1);
    assert_eq!(rec.bytes, 10);
    assert!(!t_a.join("target").exists());
    assert!(t_a.join("a.txt").exists());

    let out_a = collect(&repo, &t_a, "swarm/a", &base, false).unwrap();
    assert!(out_a.kept);
    assert_eq!(out_a.commits, 1);

    // Second branch merged with first via integrate
    let t_b = root.join("trees").join("b");
    prepare_isolation(&repo, &t_b, "swarm/b", &base, false).unwrap();
    fs::write(t_b.join("b.txt"), "from b\n").unwrap();
    git_ok(&t_b, &["add", "b.txt"]);
    git_ok(&t_b, &["commit", "-q", "-m", "add b"]);

    let t_into = root.join("trees").join("into");
    let merged = integrate(
        &repo,
        &t_into,
        "swarm/into",
        &base,
        &["swarm/a".to_string(), "swarm/b".to_string()],
        false,
    )
    .unwrap();
    assert!(merged.conflicts.is_empty());
    assert_eq!(merged.merged.len(), 2);
    assert!(t_into.join("a.txt").exists());
    assert!(t_into.join("b.txt").exists());

    release_engine(&claim);
    let _ = fs::remove_dir_all(&root);
}
