//! Wave 2b parity tests — WSL & Worktrees.
//! Ported from `0.4.1:plugins/swarm/tests/{reclaim,worktree-integrate,worktree-lfs,wsl-lifecycle,wsl-plugin-copy,wsl-paths,wsl-service-paths,task-key-wsl,conflict-remedy,worktree.win}.test.mjs`.

use serde_json::json;
use std::fs;
use std::path::Path;

use swarm::git::git;
use swarm::manifest::CONFLICT_REMEDY;
use swarm::paths::run_scope_key;
use swarm::reclaim::reclaim_tree;
use swarm::task_key::{same_definition, task_key};
use swarm::temp_dir::swarm_temp_dir;
use swarm::worktree::{integrate, prepare_isolation};
use swarm::wsl::lifecycle::{ensure_token, render_unit_text};
use swarm::wsl::paths::{
    SERVICE_BIN_REL, SERVICE_SHIM, SERVICE_UNIT_REL, is_service_entry, is_windows_path, trim_sep,
};
use swarm::wsl::plugin_copy::{COMPLETE_MARKER, ensure_plugin_copy};

fn init_repo(dir: &Path) -> String {
    assert_eq!(git(&["init", "-b", "main"], dir).status, Some(0));
    assert_eq!(git(&["config", "user.email", "t@t.local"], dir).status, Some(0));
    assert_eq!(git(&["config", "user.name", "T"], dir).status, Some(0));
    fs::write(dir.join(".gitignore"), "target/\nnode_modules/\n").unwrap();
    fs::write(dir.join("file.txt"), "base\n").unwrap();
    assert_eq!(git(&["add", "."], dir).status, Some(0));
    assert_eq!(git(&["commit", "-m", "init"], dir).status, Some(0));
    git(&["rev-parse", "HEAD"], dir).stdout.trim().to_string()
}

#[test]
fn reclaim_removes_ignored_dirs_and_preserves_tracked_uncommitted_and_non_worktrees() {
    let tmp = swarm_temp_dir("parity-reclaim-").unwrap();
    let repo = tmp.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let base = init_repo(&repo);

    // Main checkout is NOT a linked worktree -> skipped
    let main_res = reclaim_tree(&repo, &["target".to_string()]).unwrap();
    assert_eq!(main_res.skipped, Some("not a worktree root"));

    // Linked worktree with ignored target/ + nested node_modules/ + uncommitted edit
    let wt = tmp.join("wt");
    prepare_isolation(&repo, &wt, "swarm/reclaim-test", &base, false).unwrap();
    fs::create_dir_all(wt.join("target/debug")).unwrap();
    fs::write(wt.join("target/debug/bin"), "x".repeat(512)).unwrap();
    fs::create_dir_all(wt.join("pkg/node_modules/a")).unwrap();
    fs::write(wt.join("pkg/node_modules/a/index.js"), "export {};").unwrap();
    fs::create_dir_all(wt.join("target_other")).unwrap();
    fs::write(wt.join("target_other/keep.txt"), "keep").unwrap();
    fs::write(wt.join("file.txt"), "modified uncommitted\n").unwrap();

    let res = reclaim_tree(&wt, &["target".to_string(), "node_modules".to_string()]).unwrap();
    assert_eq!(res.skipped, None);
    assert!(!wt.join("target").exists(), "ignored target/ must be removed");
    assert!(!wt.join("pkg/node_modules").exists(), "nested ignored node_modules/ must be removed");
    assert!(wt.join("target_other/keep.txt").exists(), "substring-named dir untouched");
    assert_eq!(fs::read_to_string(wt.join("file.txt")).unwrap(), "modified uncommitted\n");
    assert!(res.bytes >= 512);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn integrate_stops_on_first_conflict_leaves_markers_and_refuses_unfinished_merge() {
    let tmp = swarm_temp_dir("parity-int-").unwrap();
    let repo = tmp.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let base = init_repo(&repo);

    // Branch A modifies file.txt -> "from A"
    let wt_a = tmp.join("wt-a");
    prepare_isolation(&repo, &wt_a, "swarm/a", &base, false).unwrap();
    fs::write(wt_a.join("file.txt"), "from A\n").unwrap();
    assert_eq!(git(&["add", "file.txt"], &wt_a).status, Some(0));
    assert_eq!(git(&["commit", "-m", "A"], &wt_a).status, Some(0));

    // Branch B modifies file.txt -> "from B" (conflicts with A)
    let wt_b = tmp.join("wt-b");
    prepare_isolation(&repo, &wt_b, "swarm/b", &base, false).unwrap();
    fs::write(wt_b.join("file.txt"), "from B\n").unwrap();
    assert_eq!(git(&["add", "file.txt"], &wt_b).status, Some(0));
    assert_eq!(git(&["commit", "-m", "B"], &wt_b).status, Some(0));

    // Branch C adds c.txt (must NOT be merged after B conflicts)
    let wt_c = tmp.join("wt-c");
    prepare_isolation(&repo, &wt_c, "swarm/c", &base, false).unwrap();
    fs::write(wt_c.join("c.txt"), "from C\n").unwrap();
    assert_eq!(git(&["add", "c.txt"], &wt_c).status, Some(0));
    assert_eq!(git(&["commit", "-m", "C"], &wt_c).status, Some(0));

    let into = tmp.join("into");
    let out = integrate(
        &repo,
        &into,
        "swarm/into",
        &base,
        &["swarm/a".into(), "swarm/b".into(), "swarm/c".into()],
    )
    .unwrap();
    assert_eq!(out.merged, vec!["swarm/a"]);
    assert_eq!(out.conflicts.len(), 1);
    assert!(out.conflicts[0].contains("swarm/b") && out.conflicts[0].contains("file.txt"));
    assert!(
        fs::read_to_string(into.join("file.txt")).unwrap().contains("<<<<<<<"),
        "conflict markers must stay in place"
    );
    assert!(!into.join("c.txt").exists(), "branch C must not be merged after B conflicts");

    // Re-running integrate on a tree with MERGE_HEAD must refuse
    let err = integrate(&repo, &into, "swarm/into", &base, &["swarm/c".into()]).unwrap_err();
    assert!(err.contains("MERGE_HEAD"));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn wsl_lifecycle_unit_has_killmode_and_memorymax_and_token_is_idempotent() {
    let unit = render_unit_text("/home/u/.swarm/copies/0.4.8", "/home/u/.swarm", "ubuntu", "/usr/bin");
    assert!(unit.contains("KillMode=process"));
    assert!(unit.contains("MemoryMax=75%"));

    let tmp = swarm_temp_dir("parity-tok-").unwrap();
    let t1 = ensure_token(&tmp).unwrap();
    assert_eq!(t1.len(), 64);
    let t2 = ensure_token(&tmp).unwrap();
    assert_eq!(t1, t2, "ensure_token must be idempotent");
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn plugin_copy_redoes_incomplete_target_dir_lacking_complete_marker() {
    let tmp = swarm_temp_dir("parity-pcopy-").unwrap();
    let src = tmp.join("src");
    let copies = tmp.join("copies");
    fs::create_dir_all(src.join("bin")).unwrap();
    fs::write(src.join("package.json"), r#"{"name":"swarm","version":"0.4.9"}"#).unwrap();
    fs::write(src.join("README.md"), "hello\n").unwrap();

    // First copy excludes generated bin/swarm so it writes PENDING_MARKER
    let (id, target, complete) = ensure_plugin_copy(&src, &copies, None).unwrap();
    assert!(!complete);
    assert!(target.join("README.md").exists());
    assert!(!target.join(COMPLETE_MARKER).exists());

    // Simulate a half-copy: remove README.md from target (no COMPLETE_MARKER)
    fs::remove_file(target.join("README.md")).unwrap();

    // ensure_plugin_copy must redo the copy and restore README.md
    let (id2, target2, _) = ensure_plugin_copy(&src, &copies, None).unwrap();
    assert_eq!(id, id2);
    assert_eq!(target, target2);
    assert!(target2.join("README.md").exists(), "half-copy lacking COMPLETE_MARKER must be redone");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn wsl_paths_task_key_and_conflict_remedy_invariants() {
    assert_eq!(trim_sep("/"), "/");
    assert_eq!(trim_sep("//"), "/");
    assert_eq!(trim_sep("C:/"), "C:/");
    assert_eq!(trim_sep("/a/b/"), "/a/b");
    assert!(is_windows_path(r"C:\code\repo"));
    assert!(is_windows_path("D:/work"));
    assert!(!is_windows_path("/mnt/c/code"));
    assert!(is_service_entry(&format!("/home/u/.swarm/copies/v/{SERVICE_BIN_REL}")));
    assert!(!is_service_entry("/home/u/.swarm/other"));
    assert!(!SERVICE_UNIT_REL.is_empty() && !SERVICE_SHIM.is_empty());
    assert!(CONFLICT_REMEDY.contains("swarm status") && CONFLICT_REMEDY.contains("resultsDir"));

    // task_key same_definition matches unquoted prior.cwd snapshot root (no trailing '/')
    let t1 = json!({
        "id": "walk",
        "model": "sonnet",
        "provider": "claude",
        "prompt": "inspect",
        "cwd": "/home/u/.swarm-service/snapshots/run-111-222"
    });
    let t2 = json!({
        "id": "walk",
        "model": "sonnet",
        "provider": "claude",
        "prompt": "inspect",
        "cwd": "/home/u/.swarm-service/snapshots/run-999-888"
    });
    assert_eq!(task_key(&t1), task_key(&t2));
    let prior = json!({
        "ok": true,
        "key": task_key(&t1),
        "cwd": "/home/u/.swarm-service/snapshots/run-111-222"
    });
    assert!(same_definition(&prior, &t2));

    #[cfg(windows)]
    assert_eq!(
        run_scope_key(Path::new(r"C:\Users\Test\Run-1")),
        run_scope_key(Path::new(r"c:\users\test\run-1"))
    );
}
