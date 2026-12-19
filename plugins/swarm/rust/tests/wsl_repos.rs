use serde_json::json;
use std::fs;
use std::sync::Arc;

use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::client::{register_clone, service_base_url};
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
