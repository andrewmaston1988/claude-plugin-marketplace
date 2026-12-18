use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn bin() -> &'static str {
    env!("CARGO_BIN_EXE_swarm")
}

fn plugin_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("swarm-preview-int-{}-{tag}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let canon = fs::canonicalize(&dir).unwrap_or(dir);
    let s = canon.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
}

fn init_git_repo(dir: &PathBuf) {
    let r = Command::new("git")
        .args(["init", "-q"])
        .current_dir(dir)
        .status()
        .unwrap();
    assert!(r.success(), "git init failed");
}

#[test]
fn native_run_preview_works_without_node_and_issues_confirm_token() {
    let root = temp_dir("native");
    let repo = root.join("repo");
    let state = root.join("state");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&state).unwrap();
    init_git_repo(&repo);

    let repo_str = repo.to_string_lossy().replace('\\', "/");
    fs::write(
        state.join("config.json"),
        json!({
            "allowedRoots": [repo_str],
            "providers": {
                "claude": { "enabled": true },
                "ollama": { "enabled": false }
            }
        })
        .to_string(),
    )
    .unwrap();

    let manifest = repo.join("plan.json");
    fs::write(
        &manifest,
        json!({
            "goal": "Preview {{args.scope}}",
            "tasks": [{
                "id": "scan",
                "provider": "claude",
                "model": "claude-sonnet-4-6",
                "prompt": "Inspect {{args.scope}}"
            }]
        })
        .to_string(),
    )
    .unwrap();

    let out = Command::new(bin())
        .args([
            "--plugin-root",
            plugin_root().to_str().unwrap(),
            "--state-dir",
            state.to_str().unwrap(),
            "run",
            manifest.to_str().unwrap(),
            "--args",
            r#"{"scope":"engine"}"#,
            "--resolved",
        ])
        .current_dir(&repo)
        .env("SWARM_IMPL_TRACE", "1")
        .env("SWARM_NODE", "nonexistent-node-binary-for-test")
        .output()
        .unwrap();

    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success(),
        "preview failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
    );
    assert!(
        stderr.contains("swarm-impl: rust run:preview"),
        "expected rust trace, got stderr:\n{stderr}"
    );
    assert!(stdout.contains("manifest OK: 1 task(s)"), "stdout:\n{stdout}");
    assert!(stdout.contains("resultsDir:"), "stdout:\n{stdout}");
    assert!(stdout.contains("resolved manifest:"), "stdout:\n{stdout}");
    assert!(stdout.contains("Inspect engine"), "stdout:\n{stdout}");
    assert!(stdout.contains("--confirm "), "stdout:\n{stdout}");

    // Confirm token file must exist under <state>/validated/
    let validated_dir = state.join("validated");
    let entries: Vec<_> = fs::read_dir(&validated_dir)
        .unwrap()
        .flatten()
        .collect();
    assert_eq!(entries.len(), 1, "expected 1 token file in validated/");

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn native_run_preview_refuses_invalid_manifest() {
    let root = temp_dir("invalid");
    let repo = root.join("repo");
    let state = root.join("state");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&state).unwrap();
    init_git_repo(&repo);

    let repo_str = repo.to_string_lossy().replace('\\', "/");
    fs::write(
        state.join("config.json"),
        json!({
            "allowedRoots": [repo_str],
            "providers": { "claude": { "enabled": true } }
        })
        .to_string(),
    )
    .unwrap();

    let manifest = repo.join("bad.json");
    fs::write(
        &manifest,
        json!({
            "tasks": [{
                "id": "a",
                "provider": "claude",
                "model": "claude-sonnet-4-6",
                "prompt": "hi",
                "isolation": "worktree"
            }]
        })
        .to_string(),
    )
    .unwrap();

    let out = Command::new(bin())
        .args([
            "--plugin-root",
            plugin_root().to_str().unwrap(),
            "--state-dir",
            state.to_str().unwrap(),
            "run",
            manifest.to_str().unwrap(),
        ])
        .current_dir(&repo)
        .env("SWARM_IMPL_TRACE", "1")
        .output()
        .unwrap();

    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("isolation was removed"), "stderr:\n{stderr}");

    let _ = fs::remove_dir_all(&root);
}
