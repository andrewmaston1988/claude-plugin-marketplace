use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::Command;

use swarm::config::runs_key_for;
use swarm::git::real_repo_toplevel;
use swarm::manifest::default_results_dir;
use swarm::temp_dir::swarm_temp_dir;

fn git_ok(cwd: &Path, args: &[&str]) {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn runs_dir_and_default_results_dir_file_linked_worktree_under_main_checkout_output() {
    let tmp = swarm_temp_dir("runs-dir-wt-").unwrap();
    let main_repo = tmp.join("main-repo");
    let linked_wt = tmp.join("linked-wt");
    let raw_state_dir = tmp.join("state");
    fs::create_dir_all(&main_repo).unwrap();
    fs::create_dir_all(&raw_state_dir).unwrap();
    let state_dir = swarm::paths::state_dir(&tmp, Some(raw_state_dir.into_os_string())).unwrap();

    git_ok(&main_repo, &["init", "-b", "main"]);
    git_ok(&main_repo, &["config", "user.email", "test@example.com"]);
    git_ok(&main_repo, &["config", "user.name", "Test"]);
    fs::write(main_repo.join("README.md"), "hello\n").unwrap();
    git_ok(&main_repo, &["add", "README.md"]);
    git_ok(&main_repo, &["commit", "-m", "init"]);
    git_ok(
        &main_repo,
        &[
            "worktree",
            "add",
            "-b",
            "feature-wt",
            linked_wt.to_str().unwrap(),
            "main",
        ],
    );

    let main_top = real_repo_toplevel(&main_repo).expect("main toplevel");
    let wt_top = real_repo_toplevel(&linked_wt).expect("worktree toplevel");
    assert_eq!(
        runs_key_for(&wt_top),
        runs_key_for(&main_top),
        "linked worktree must resolve to main checkout's encoded project key"
    );

    let project_key = runs_key_for(&main_top);
    let expected_primary = state_dir.join("output").join(&project_key);
    let expected_legacy = state_dir.join("runs").join(&project_key);

    // 1. default_results_dir from linked worktree lands under output/<encoded-main>/<stem>-1
    let manifest = linked_wt.join("review-demo.json");
    let res_dir = default_results_dir(&manifest, &wt_top, None, &state_dir, 30_000).unwrap();
    assert_eq!(res_dir, expected_primary.join("review-demo-1"));

    // 2. `swarm runs-dir --repo <linked-wt>` prints the primary output/<encoded-main> path
    let bin = env!("CARGO_BIN_EXE_swarm");
    let plain = Command::new(bin)
        .args([
            "--state-dir",
            state_dir.to_str().unwrap(),
            "runs-dir",
            "--repo",
            linked_wt.to_str().unwrap(),
        ])
        .output()
        .expect("run swarm runs-dir");
    assert!(
        plain.status.success(),
        "runs-dir failed: {}",
        String::from_utf8_lossy(&plain.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&plain.stdout).trim(),
        expected_primary.to_string_lossy()
    );

    // 3. `--json` exposes project, toplevel, dir, and [output/<project>, runs/<project>] roots
    let js = Command::new(bin)
        .args([
            "--state-dir",
            state_dir.to_str().unwrap(),
            "runs-dir",
            "--repo",
            linked_wt.to_str().unwrap(),
            "--json",
        ])
        .output()
        .expect("run swarm runs-dir --json");
    assert!(js.status.success());
    let parsed: Value = serde_json::from_slice(&js.stdout).expect("valid json");
    assert_eq!(parsed["project"], project_key);
    assert_eq!(parsed["dir"], expected_primary.to_string_lossy().as_ref());
    let roots: Vec<&str> = parsed["roots"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(
        roots,
        vec![
            expected_primary.to_string_lossy().as_ref(),
            expected_legacy.to_string_lossy().as_ref(),
        ]
    );

    // 4. Non-git directory exits non-zero
    let non_git = tmp.join("not-a-repo");
    fs::create_dir_all(&non_git).unwrap();
    let bad = Command::new(bin)
        .args([
            "--state-dir",
            state_dir.to_str().unwrap(),
            "runs-dir",
            "--repo",
            non_git.to_str().unwrap(),
        ])
        .output()
        .expect("run swarm runs-dir on non-git");
    assert!(!bad.status.success());

    let _ = fs::remove_dir_all(&tmp);
}
