use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::process::Command;

use swarm::manifest::loader::{LoadOptions, load_manifest};
use swarm::roots::is_under_root;
use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::client::keepalive_argv;

#[test]
fn allowed_roots_matches_wsl_mnt_path_against_windows_root_without_widening() {
    assert!(
        is_under_root("/mnt/c/code/aegis-noir", "C:/code"),
        "/mnt/c/code/aegis-noir must match C:/code"
    );
    assert!(
        is_under_root(
            "/mnt/c/code/.worktrees/aegis-noir/visual-language",
            r"C:\code"
        ),
        "WSL /mnt/c worktree must match C:\\code"
    );
    assert!(
        is_under_root("C:/code/aegis-noir", "/mnt/c/code"),
        "Windows path must match /mnt/c/code root"
    );
    // Strictness: must NOT widen allowedRoots
    assert!(!is_under_root("/mnt/c/other/aegis-noir", "C:/code"));
    assert!(!is_under_root("/mnt/c/code-extra/aegis-noir", "C:/code"));
    assert!(!is_under_root("/mnt/d/code/aegis-noir", "C:/code"));
    assert!(!is_under_root("/home/ubuntu/code/aegis-noir", "C:/code"));
}

#[test]
fn keepalive_argv_invokes_wsl_directly_without_cmd_start() {
    let args = keepalive_argv("ubuntu");
    assert_eq!(args.first().map(String::as_str), Some("-d"));
    assert_eq!(args.get(1).map(String::as_str), Some("ubuntu"));
    assert!(
        !args.iter().any(|a| a.eq_ignore_ascii_case("start") || a.eq_ignore_ascii_case("/c")),
        "keepalive must spawn wsl.exe directly with CREATE_NO_WINDOW, not cmd.exe /C start: {args:?}"
    );
}

#[test]
fn load_manifest_judges_wsl_snapshot_by_windows_logical_repo_root() {
    let tmp = swarm_temp_dir("wsl-snap-gov-").unwrap();
    let snap = tmp.join("wsl-home/.swarm-service/snapshots/run-123");
    let home = tmp.join("swarm-home");
    fs::create_dir_all(&snap).unwrap();
    fs::create_dir_all(&home).unwrap();

    // Initialize a real git repo in snap (simulating native ext4 WSL snapshot outside C:/code)
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&snap)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {:?} failed", args);
    };
    run_git(&["init", "--quiet"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    fs::write(snap.join("README.md"), "hello\n").unwrap();
    run_git(&["add", "README.md"]);
    run_git(&["commit", "-m", "init", "--quiet"]);

    let manifest_path = tmp.join("review-visual-language.json");
    fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&json!({
            "tasks": [{
                "id": "walk-0",
                "provider": "codex",
                "model": "gpt-5.4",
                "prompt": "inspect README.md",
                "cwd": snap.to_string_lossy()
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    let cfg = json!({
        "allowedRoots": ["C:/code"],
        "providers": {
            "codex": {
                "enabled": true,
                "allowedRoots": ["C:/code"],
                "models": ["gpt-5.4"]
            }
        }
    });
    let mut env = HashMap::new();
    env.insert("SWARM_LOGICAL_REPO".to_string(), "C:/code/aegis-noir".to_string());
    env.insert(
        "SWARM_SNAPSHOT_DIR".to_string(),
        snap.to_string_lossy().into_owned(),
    );
    let cache = vec![json!({ "provider": "codex", "id": "gpt-5.4", "contextWindow": 200000 })];

    let loaded = load_manifest(
        &manifest_path.to_string_lossy(),
        &cfg,
        &snap,
        &LoadOptions {
            args: None,
            from_registry: false,
            ref_name: None,
            cache: &cache,
            headroom: None,
            preview_resume: false,
            home: &home,
            env: &env,
            platform: "linux",
        },
    )
    .expect("WSL snapshot run under Windows logical repo C:/code/aegis-noir must pass allowedRoots");

    let results_dir = loaded.plan["resultsDir"].as_str().unwrap_or("");
    assert!(
        results_dir.contains("C--code-aegis-noir"),
        "resultsDir must encode Windows logical main repo C--code-aegis-noir, got: {results_dir}"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn stage_translated_manifest_maps_windows_worktree_cwd_to_snapshot_and_preserves_stem() {
    use swarm::wsl::exec::stage_translated_manifest;
    use swarm::wsl::translate::{PathTranslator, RepoEntry};

    let tmp = swarm_temp_dir("wsl-stage-manifest-").unwrap();
    let svc_dir = tmp.join(".swarm-service");
    fs::create_dir_all(&svc_dir).unwrap();
    let manifest_path = tmp.join("review-visual-language-e1ceb2c-09d3fd9.json");
    fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&json!({
            "tasks": [{
                "id": "walk-0",
                "provider": "codex",
                "model": "gpt-5.4",
                "cwd": r"C:\code\.worktrees\aegis-noir\visual-language",
                "mustRead": [
                    r"C:\Users\Andrew\.code-review\bundles\preflight.json",
                    { "index": r"C:\Users\Andrew\.code-review\bundles\index.json", "lane": 0 }
                ],
                "prompt": r"Read C:\Users\Andrew\.code-review\bundles\preflight.json"
            }]
        }))
        .unwrap(),
    )
    .unwrap();

    let mut tr = PathTranslator::new(
        vec![RepoEntry {
            logical: "C:/code/.worktrees/aegis-noir/visual-language".to_string(),
            requester: "C:/code/.worktrees/aegis-noir/visual-language".to_string(),
            physical: "/home/ubuntu/.swarm-service/clones/visual-language-12345678".to_string(),
            snapshot: Some("/home/ubuntu/.swarm-service/snapshots/run-1-1000".to_string()),
        }],
        None,
        Some("/mnt".to_string()),
    );

    let (stage_dir, staged_file) =
        stage_translated_manifest(&manifest_path, &svc_dir, &mut tr).expect("manifest staged");
    assert_eq!(
        staged_file.file_name().unwrap().to_string_lossy(),
        "review-visual-language-e1ceb2c-09d3fd9.json"
    );
    let doc: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&staged_file).unwrap()).unwrap();
    assert_eq!(
        doc["tasks"][0]["cwd"].as_str(),
        Some("/home/ubuntu/.swarm-service/snapshots/run-1-1000")
    );
    assert_eq!(
        doc["tasks"][0]["mustRead"][0].as_str(),
        Some("/mnt/c/Users/Andrew/.code-review/bundles/preflight.json")
    );
    assert_eq!(
        doc["tasks"][0]["mustRead"][1]["index"].as_str(),
        Some("/mnt/c/Users/Andrew/.code-review/bundles/index.json")
    );
    assert!(
        doc["tasks"][0]["prompt"]
            .as_str()
            .unwrap()
            .contains("/mnt/c/Users/Andrew/.code-review/bundles/preflight.json")
    );

    let _ = fs::remove_dir_all(&stage_dir);
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn confirm_key_and_task_key_stay_stable_across_different_snapshot_ids() {
    use swarm::task_key::task_key;
    use swarm::validated::{consume_token, issue_token, validation_key};
    use swarm::wsl::exec::{compute_wsl_confirm_key, stage_translated_manifest};
    use swarm::wsl::translate::{PathTranslator, RepoEntry};

    let tmp = swarm_temp_dir("wsl-confirm-roundtrip-").unwrap();
    let svc_dir = tmp.join(".swarm-service");
    let home = tmp.join("swarm-home");
    fs::create_dir_all(&svc_dir).unwrap();
    fs::create_dir_all(&home).unwrap();

    let child_path = tmp.join("child.json");
    fs::write(
        &child_path,
        serde_json::to_string_pretty(&json!({
            "tasks": [{ "id": "sub", "model": "gpt-5.4", "prompt": "v1" }]
        }))
        .unwrap(),
    )
    .unwrap();

    let manifest_path = tmp.join("review.json");
    fs::write(
        &manifest_path,
        serde_json::to_string_pretty(&json!({
            "tasks": [
                {
                    "id": "walk-0",
                    "provider": "codex",
                    "model": "gpt-5.4",
                    "cwd": r"C:\code\.worktrees\aegis-noir\visual-language",
                    "prompt": "inspect"
                },
                {
                    "id": "sub-plan",
                    "manifest": "child.json"
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();

    // Preview call uses snapshot run-100-1000; confirm call uses snapshot run-200-2000.
    let mut tr1 = PathTranslator::new(
        vec![RepoEntry {
            logical: "C:/code/.worktrees/aegis-noir/visual-language".to_string(),
            requester: "C:/code/.worktrees/aegis-noir/visual-language".to_string(),
            physical: "/home/ubuntu/.swarm-service/clones/vl-12345678".to_string(),
            snapshot: Some("/home/ubuntu/.swarm-service/snapshots/run-100-1000".to_string()),
        }],
        None,
        Some("/mnt".to_string()),
    );
    let mut tr2 = PathTranslator::new(
        vec![RepoEntry {
            logical: "C:/code/.worktrees/aegis-noir/visual-language".to_string(),
            requester: "C:/code/.worktrees/aegis-noir/visual-language".to_string(),
            physical: "/home/ubuntu/.swarm-service/clones/vl-12345678".to_string(),
            snapshot: Some("/home/ubuntu/.swarm-service/snapshots/run-200-2000".to_string()),
        }],
        None,
        Some("/mnt".to_string()),
    );

    let (d1, f1) = stage_translated_manifest(&manifest_path, &svc_dir, &mut tr1).unwrap();
    let (d2, f2) = stage_translated_manifest(&manifest_path, &svc_dir, &mut tr2).unwrap();

    // Staged files differ, so hashing staged files would fail confirm; compute_wsl_confirm_key stays stable.
    assert_ne!(
        validation_key(&[f1.clone()], None).unwrap(),
        validation_key(&[f2.clone()], None).unwrap()
    );
    let argv = vec![manifest_path.to_string_lossy().into_owned()];
    let key_preview = compute_wsl_confirm_key(&manifest_path, &argv).unwrap();
    let key_confirm = compute_wsl_confirm_key(&manifest_path, &argv).unwrap();
    assert_eq!(key_preview, key_confirm);

    let tok = issue_token(&home, &key_preview).unwrap();
    assert!(
        consume_token(&home, &key_confirm, &tok),
        "confirm token issued on preview must consume cleanly on confirm"
    );

    // Editing a child manifest MUST invalidate the confirm key.
    fs::write(
        &child_path,
        serde_json::to_string_pretty(&json!({
            "tasks": [{ "id": "sub", "model": "gpt-5.4", "prompt": "v2-tampered" }]
        }))
        .unwrap(),
    )
    .unwrap();
    let key_after_child_edit = compute_wsl_confirm_key(&manifest_path, &argv).unwrap();
    assert_ne!(
        key_preview, key_after_child_edit,
        "editing a child manifest must change the WSL confirm key"
    );

    // task_key must ALSO be identical across different snapshot root cwds (for --redo / resume)
    let doc1: serde_json::Value = serde_json::from_str(&fs::read_to_string(&f1).unwrap()).unwrap();
    let doc2: serde_json::Value = serde_json::from_str(&fs::read_to_string(&f2).unwrap()).unwrap();
    assert_eq!(
        task_key(&doc1["tasks"][0]),
        task_key(&doc2["tasks"][0]),
        "task_key must mask snapshot root cwd without requiring a trailing slash"
    );

    let _ = fs::remove_dir_all(&d1);
    let _ = fs::remove_dir_all(&d2);
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn dispatch_governance_allows_wsl_snapshot_cwd_via_logical_repo_and_rejects_outside_roots() {
    use swarm::dispatch::validate_dispatch_policy;
    use swarm::git::RepoLookup;
    use swarm::governance::GovernanceIo;

    let snap = "/home/ubuntu/.swarm-service/snapshots/run-66920-1797815813758";
    let cfg = json!({
        "allowedRoots": ["C:/code"],
        "providers": {
            "codex": {
                "enabled": true,
                "allowedRoots": ["C:/code"],
                "models": ["gpt-6.1-terra"]
            }
        }
    });
    let task = json!({
        "id": "walk-0",
        "provider": "codex",
        "model": "gpt-6.1-terra",
        "originalCwd": snap,
        "cwd": snap
    });
    let mut env = HashMap::new();
    env.insert("SWARM_LOGICAL_REPO".to_string(), "C:/code/aegis-noir".to_string());
    env.insert("SWARM_SNAPSHOT_DIR".to_string(), snap.to_string());

    let no_lookup = |_: &std::path::Path| RepoLookup::None("not a repo");
    let gov_io = GovernanceIo {
        home: std::path::PathBuf::from("/mnt/c/Users/Andrew/.swarm"),
        tree_roots: vec![],
        repo_lookup: &no_lookup,
        retry_delay_ms: 0,
    };

    validate_dispatch_policy(&task, "codex", "gpt-6.1-terra", &cfg, &env, &gov_io)
        .expect("dispatch-time governance must map WSL snapshot cwd via SWARM_LOGICAL_REPO");

    // Negative check: logical repo outside allowedRoots must STILL be refused
    env.insert("SWARM_LOGICAL_REPO".to_string(), "D:/secret/repo".to_string());
    assert!(
        validate_dispatch_policy(&task, "codex", "gpt-6.1-terra", &cfg, &env, &gov_io).is_err(),
        "snapshot mapped to a logical repo outside allowedRoots must be refused"
    );
}

#[test]
fn dispatch_governance_allows_swarm_writer_tree_cut_from_wsl_clone() {
    use swarm::dispatch::validate_dispatch_policy;
    use swarm::git::repo_lookup;
    use swarm::governance::GovernanceIo;
    use swarm::wsl::repos::ensure_clone;

    let tmp = swarm_temp_dir("wsl-writer-tree-gov-").unwrap();
    let clone_root = tmp.join("clones");
    let swarm_home = tmp.join("swarm-home");
    let writer_tree = swarm_home.join("output/C--code-aegis-noir/run-1/trees/find-scope");
    fs::create_dir_all(&clone_root).unwrap();
    fs::create_dir_all(&swarm_home).unwrap();

    // Create a WSL clone registered for C:/code/aegis-noir, and cut a writer worktree from it
    let physical = ensure_clone("aegis-noir-1234", "C:/code/aegis-noir", &clone_root, true).unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&physical)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {:?} failed", args);
    };
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    fs::write(physical.join("README.md"), "hi\n").unwrap();
    run_git(&["add", "README.md"]);
    run_git(&["commit", "-m", "init", "--quiet"]);
    let wt_s = writer_tree.to_string_lossy().into_owned();
    run_git(&["worktree", "add", "--detach", &wt_s, "HEAD"]);

    let cfg = json!({
        "allowedRoots": ["C:/code"],
        "providers": {
            "codex": {
                "enabled": true,
                "allowedRoots": ["C:/code"],
                "models": ["gpt-6.1-terra"]
            }
        }
    });
    let task = json!({
        "id": "find-scope",
        "provider": "codex",
        "model": "gpt-6.1-terra",
        "originalCwd": wt_s,
        "cwd": wt_s
    });
    let gov_io = GovernanceIo {
        home: swarm_home.clone(),
        tree_roots: vec![],
        repo_lookup: &repo_lookup,
        retry_delay_ms: 0,
    };

    validate_dispatch_policy(
        &task,
        "codex",
        "gpt-6.1-terra",
        &cfg,
        &HashMap::new(),
        &gov_io,
    )
    .expect("writer worktree under SWARM_HOME cut from a WSL clone of C:/code/aegis-noir must pass dispatch governance");

    // Negative check: a clone whose swarm.logicalRepo is outside C:/code must be refused
    run_git(&["config", "--local", "swarm.logicalRepo", "D:/other/secret"]);
    assert!(
        validate_dispatch_policy(
            &task,
            "codex",
            "gpt-6.1-terra",
            &cfg,
            &HashMap::new(),
            &gov_io,
        )
        .is_err(),
        "writer tree from clone outside allowedRoots must be refused"
    );

    let _ = fs::remove_dir_all(&tmp);
}
