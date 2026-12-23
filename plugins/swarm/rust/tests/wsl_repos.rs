use serde_json::json;
use std::fs;
use std::sync::Arc;

use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::client::{register_clone, service_base_url};
use swarm::wsl::forward::push_repo_snapshot;
use swarm::wsl::run_mirror::{MIRROR_MARK, mirror_runs, stop_mirrored_run};
use swarm::wsl::service::{ServiceConfig, start_service};

#[tokio::test]
async fn clone_registration_mirror_roundtrip_and_stop() {
    let tmp = swarm_temp_dir("wsl-repos-").unwrap();
    let clone_root = tmp.join("clones");
    let runs_root = tmp.join("runs");
    let mirror_target = tmp.join("mirrored-run");
    fs::create_dir_all(&clone_root).unwrap();

    // Seed a service run dir with wsl.json + run.log
    let svc_run = runs_root.join("proj1").join("run-1");
    fs::create_dir_all(&svc_run).unwrap();
    fs::write(
        svc_run.join("wsl.json"),
        serde_json::to_string(&json!({
            "host": "wsl:ubuntu",
            "requester": mirror_target.to_string_lossy(),
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(svc_run.join("run.log"), "{\"event\":\"run-start\"}\n").unwrap();

    let running = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok-git".to_string())),
        version: "0.4.1".to_string(),
        clone_root: Some(clone_root.clone()),
        runs_root: Some(runs_root.clone()),
        service_dir: None,
        snapshot_min_age: std::time::Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base = service_base_url(running.port());

    // Register clone and reject conflicting logical repo (409)
    register_clone(&base, "tok-git", "demo-repo", "C:/code/demo")
        .await
        .unwrap();
    assert!(clone_root.join("demo-repo").join(".git").is_dir());
    let conflict = register_clone(&base, "tok-git", "demo-repo", "C:/code/other").await;
    assert!(conflict.is_err());

    // Mirror run bytes + marker, then stop it via POST /v1/runs/<id>/stop
    let summary = mirror_runs(&base, "tok-git").await.unwrap();
    assert_eq!(summary.mirrored.len(), 1);
    assert!(mirror_target.join(MIRROR_MARK).exists());
    assert_eq!(
        fs::read_to_string(mirror_target.join("run.log")).unwrap(),
        "{\"event\":\"run-start\"}\n"
    );

    stop_mirrored_run(&mirror_target, &base, "tok-git")
        .await
        .unwrap();
    assert!(svc_run.join("stop").exists());

    running.shutdown();
    let _ = fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn chunked_git_push_over_post_buffer_succeeds() {
    use std::process::Command;

    let tmp = swarm_temp_dir("wsl-chunked-push-").unwrap();
    let repo = tmp.join("big-repo");
    let clone_root = tmp.join("clones");
    fs::create_dir_all(&repo).unwrap();
    fs::create_dir_all(&clone_root).unwrap();

    // Init git repo with a 2.5 MiB incompressible blob so git/curl exceeds default 1 MiB
    // http.postBuffer and sends Transfer-Encoding: chunked (no Content-Length header).
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&["init", "--quiet"]);
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    run_git(&["config", "http.postBuffer", "65536"]);

    let mut blob = vec![0u8; 2_500_000];
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    for b in &mut blob {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        *b = (state & 0xff) as u8;
    }
    fs::write(repo.join("asset.glb"), &blob).unwrap();
    run_git(&["add", "asset.glb"]);
    run_git(&["commit", "-m", "add large binary asset", "--quiet"]);

    let running = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok-chunked".to_string())),
        version: "0.4.4".to_string(),
        clone_root: Some(clone_root.clone()),
        runs_root: None,
        service_dir: None,
        snapshot_min_age: std::time::Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base = service_base_url(running.port());

    let pushed = push_repo_snapshot(&repo, &base, "tok-chunked")
        .await
        .expect("chunked snapshot push over http.postBuffer must succeed");
    let entry = pushed.expect("repo entry returned");
    let name = entry["name"].as_str().unwrap();
    let snapshot = entry["snapshot"].as_str().unwrap();
    let head = entry["head"].as_str().unwrap();

    // Verify the snapshot ref exists in the service's bare/cloned repo and matches HEAD.
    let verify = Command::new("git")
        .args(["rev-parse", "--verify", &format!("{snapshot}^{{commit}}")])
        .current_dir(clone_root.join(name))
        .output()
        .unwrap();
    assert!(verify.status.success(), "snapshot ref must exist in clone");
    assert_eq!(String::from_utf8_lossy(&verify.stdout).trim(), head);

    running.shutdown();
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn prune_stale_snapshots_removes_finished_and_orphaned_preserves_active() {
    use std::collections::HashSet;
    use std::process::Command;
    use swarm::wsl::repos::{
        SNAPSHOT_REF_PREFIX, build_snapshot, ensure_clone, prune_stale_snapshots,
    };

    let tmp = swarm_temp_dir("wsl-snap-prune-").unwrap();
    let service_dir = tmp.join(".swarm-service");
    let clone_root = service_dir.join("clones");
    let snaps_dir = service_dir.join("snapshots");
    fs::create_dir_all(&clone_root).unwrap();
    fs::create_dir_all(&snaps_dir).unwrap();

    let physical = ensure_clone("demo-repo", "C:/code/demo", &clone_root, true).unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&physical)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    fs::write(physical.join("README.md"), "hello\n").unwrap();
    run_git(&["add", "README.md"]);
    run_git(&["commit", "-m", "init", "--quiet"]);
    let head = run_git(&["rev-parse", "HEAD"]);

    let ref_active = format!("{SNAPSHOT_REF_PREFIX}snap-active");
    let ref_finished = format!("{SNAPSHOT_REF_PREFIX}snap-finished");
    run_git(&["update-ref", &ref_active, &head]);
    run_git(&["update-ref", &ref_finished, &head]);

    let dir_active = snaps_dir.join("snap-active");
    let dir_finished = snaps_dir.join("snap-finished");
    let dir_orphan = snaps_dir.join("snap-orphan");
    build_snapshot(&physical, &head, &ref_active, &dir_active).unwrap();
    build_snapshot(&physical, &head, &ref_finished, &dir_finished).unwrap();
    fs::create_dir_all(&dir_orphan).unwrap();
    fs::write(dir_orphan.join("leftover.txt"), "stale").unwrap();

    let active = HashSet::from(["snap-active".to_string()]);
    let removed = prune_stale_snapshots(
        &service_dir,
        Some(&clone_root),
        &active,
        std::time::Duration::ZERO,
    );

    assert_eq!(removed, 2, "must remove finished worktree + orphaned dir");
    assert!(dir_active.is_dir(), "active snapshot must be preserved");
    assert!(!dir_finished.exists(), "finished snapshot must be removed");
    assert!(!dir_orphan.exists(), "orphaned snapshot dir must be removed");

    let refs = run_git(&["for-each-ref", "--format=%(refname)", SNAPSHOT_REF_PREFIX]);
    assert!(refs.contains(&ref_active), "active ref must be preserved");
    assert!(!refs.contains(&ref_finished), "finished ref must be pruned");

    let _ = fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn post_exec_prune_uses_explicit_service_dir_and_preserves_fresh_refs() {
    use std::process::Command;
    use std::time::Duration;
    use swarm::wsl::client::forward_exec;
    use swarm::wsl::repos::{SNAPSHOT_REF_PREFIX, ensure_clone};

    let tmp = swarm_temp_dir("wsl-post-exec-prune-").unwrap();
    // Deliberately separate runs_root (Windows SWARM_HOME) from service_dir (WSL $HOME)
    let runs_root = tmp.join("win-swarm-home/.swarm-service/runs");
    let wsl_service_dir = tmp.join("wsl-home/.swarm-service");
    let clone_root = wsl_service_dir.join("clones");
    let wsl_snaps = wsl_service_dir.join("snapshots");
    let win_snaps = tmp.join("win-swarm-home/.swarm-service/snapshots");
    fs::create_dir_all(&runs_root).unwrap();
    fs::create_dir_all(&clone_root).unwrap();
    fs::create_dir_all(&wsl_snaps).unwrap();
    fs::create_dir_all(&win_snaps).unwrap();

    let physical = ensure_clone("demo-repo", "C:/code/demo", &clone_root, true).unwrap();
    let run_git = |args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(&physical)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {:?} failed", args);
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    };
    run_git(&["config", "user.email", "test@example.com"]);
    run_git(&["config", "user.name", "Test"]);
    fs::write(physical.join("a.txt"), "hi\n").unwrap();
    run_git(&["add", "a.txt"]);
    run_git(&["commit", "-m", "init", "--quiet"]);
    let head = run_git(&["rev-parse", "HEAD"]);

    // Fresh ref (embedded timestamp = now) must survive a live 1->0 prune with 10 min grace.
    let now_ms = swarm::markers::now_ms();
    let fresh_ref = format!("{SNAPSHOT_REF_PREFIX}run-999-{now_ms}");
    let stale_ref = format!("{SNAPSHOT_REF_PREFIX}run-111-1000");
    run_git(&["update-ref", &fresh_ref, &head]);
    run_git(&["update-ref", &stale_ref, &head]);

    // Seed an orphan dir under wsl_service_dir/snapshots and one under win_snaps.
    let wsl_orphan = wsl_snaps.join("old-snap");
    let win_other = win_snaps.join("not-wsl-snap");
    fs::create_dir_all(&wsl_orphan).unwrap();
    fs::create_dir_all(&win_other).unwrap();

    // First verify with 10 min grace: fresh_ref survives, stale_ref is pruned.
    let running = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok-prune".to_string())),
        version: "0.4.5".to_string(),
        clone_root: Some(clone_root.clone()),
        runs_root: Some(runs_root.clone()),
        service_dir: Some(wsl_service_dir.clone()),
        snapshot_min_age: Duration::from_secs(600),
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base = service_base_url(running.port());
    let code = forward_exec(
        &base,
        "tok-prune",
        &json!({ "cmd": "list", "argv": [] }),
        |_| {},
        |_| {},
    )
    .await
    .unwrap();
    assert_eq!(code, 0);
    // Allow spawn_blocking post-exec prune to complete (git subprocesses on Windows can exceed 250ms)
    let mut refs = String::new();
    for _ in 0..20 {
        refs = run_git(&["for-each-ref", "--format=%(refname)", SNAPSHOT_REF_PREFIX]);
        if !refs.contains(&stale_ref) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(refs.contains(&fresh_ref), "fresh ref must survive live->0 prune");
    assert!(!refs.contains(&stale_ref), "aged ref must be pruned on live->0");
    assert!(wsl_orphan.exists(), "freshly created dir must survive 10m grace");
    running.shutdown();

    // Now verify with ZERO grace that post-exec prune targets explicit service_dir (not runs_root.parent()).
    let running2 = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok-prune".to_string())),
        version: "0.4.5".to_string(),
        clone_root: Some(clone_root.clone()),
        runs_root: Some(runs_root.clone()),
        service_dir: Some(wsl_service_dir.clone()),
        snapshot_min_age: Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base2 = service_base_url(running2.port());
    let _ = forward_exec(
        &base2,
        "tok-prune",
        &json!({ "cmd": "list", "argv": [] }),
        |_| {},
        |_| {},
    )
    .await
    .unwrap();
    for _ in 0..40 {
        if !wsl_orphan.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(!wsl_orphan.exists(), "explicit service_dir/snapshots must be pruned");
    assert!(win_other.exists(), "runs_root.parent()/snapshots must NOT be touched");
    running2.shutdown();

    let _ = fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn main_and_linked_worktree_share_wsl_clone_without_collision() {
    use std::process::Command;

    let tmp = swarm_temp_dir("wsl-wt-clone-").unwrap();
    let main_repo = tmp.join("aegis-noir");
    let wt_repo = tmp.join("wt-visual");
    let clone_root_a = tmp.join("clones-a");
    let clone_root_b = tmp.join("clones-b");
    fs::create_dir_all(&main_repo).unwrap();
    fs::create_dir_all(&clone_root_a).unwrap();
    fs::create_dir_all(&clone_root_b).unwrap();

    let run_git = |cwd: &std::path::Path, args: &[&str]| {
        let out = Command::new("git")
            .args(args)
            .current_dir(cwd)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr)
        );
    };
    run_git(&main_repo, &["init", "--quiet"]);
    run_git(&main_repo, &["config", "user.email", "t@e.st"]);
    run_git(&main_repo, &["config", "user.name", "t"]);
    fs::write(main_repo.join("a.txt"), "one\n").unwrap();
    run_git(&main_repo, &["add", "."]);
    run_git(&main_repo, &["commit", "-m", "init", "--quiet"]);
    run_git(
        &main_repo,
        &["worktree", "add", "-b", "feat", wt_repo.to_str().unwrap()],
    );
    fs::write(wt_repo.join("b.txt"), "two\n").unwrap();
    run_git(&wt_repo, &["add", "."]);
    run_git(&wt_repo, &["commit", "-m", "feat", "--quiet"]);

    // Direction 1: main checkout registers first, then linked worktree pushes to the same clone.
    let svc_a = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok-wt".to_string())),
        version: "0.4.10".to_string(),
        clone_root: Some(clone_root_a.clone()),
        runs_root: None,
        service_dir: None,
        snapshot_min_age: std::time::Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base_a = service_base_url(svc_a.port());
    let main_entry = push_repo_snapshot(&main_repo, &base_a, "tok-wt")
        .await
        .expect("main checkout push must succeed")
        .unwrap();
    let wt_entry = push_repo_snapshot(&wt_repo, &base_a, "tok-wt")
        .await
        .expect("linked worktree push must reuse main checkout clone")
        .unwrap();
    assert_eq!(wt_entry["name"], main_entry["name"]);
    assert_eq!(wt_entry["mainToplevel"], main_entry["mainToplevel"]);
    assert_ne!(wt_entry["logical"], main_entry["logical"]);
    svc_a.shutdown();

    // Direction 2: linked worktree registers first, then main checkout pushes to the same clone.
    let svc_b = start_service(ServiceConfig {
        port: 0,
        read_token: Arc::new(|| Ok("tok-wt".to_string())),
        version: "0.4.10".to_string(),
        clone_root: Some(clone_root_b.clone()),
        runs_root: None,
        service_dir: None,
        snapshot_min_age: std::time::Duration::ZERO,
        heartbeat_ms: 15_000,
        exec_handler: Arc::new(|_, _, _| Box::pin(async { 0 })),
    })
    .await
    .unwrap();
    let base_b = service_base_url(svc_b.port());
    let wt_first = push_repo_snapshot(&wt_repo, &base_b, "tok-wt")
        .await
        .expect("linked worktree initial push must succeed")
        .unwrap();
    let main_second = push_repo_snapshot(&main_repo, &base_b, "tok-wt")
        .await
        .expect("main checkout push must reuse clone registered by linked worktree")
        .unwrap();
    assert_eq!(wt_first["name"], main_second["name"]);
    svc_b.shutdown();

    let _ = fs::remove_dir_all(&tmp);
}
