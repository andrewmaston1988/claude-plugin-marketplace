use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;

use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::derived_config::derive_config;
use swarm::wsl::doctor::{DoctorProbes, run_doctor};
use swarm::wsl::lifecycle::{complete_agy_registration, render_shim_text, render_unit_text};
use swarm::wsl::plugin_copy::{COMPLETE_MARKER, ensure_plugin_copy, prune_plugin_copies};
use swarm::wsl::route::{affinity_for, should_forward};

#[test]
fn unit_and_shim_escape_specials_and_reference_no_node() {
    let unit = render_unit_text("/home/u/a\"b$c%d", "/home/u/.swarm", "ubuntu", "/usr/bin");
    assert!(unit.contains("ExecStart=\"/home/u/a\\\"b$$c%%d/bin/swarm\" service run"));
    assert!(!unit.to_ascii_lowercase().contains("node"));
    assert!(unit.contains("SWARM_HOME=/home/u/.swarm"));
    assert!(unit.contains("WSL_DISTRO_NAME=ubuntu"));

    let shim = render_shim_text("/home/u/it's/copy");
    assert!(shim.contains("service \"$@\""));
    assert!(!shim.to_ascii_lowercase().contains("node"));
}

#[test]
fn plugin_copy_identity_exclusions_retention_and_agy_complete() {
    let tmp = swarm_temp_dir("wsl-copy-").unwrap();
    let src = tmp.join("plugin");
    let copies = tmp.join("copies");
    fs::create_dir_all(src.join("bin")).unwrap();
    fs::create_dir_all(src.join("rust/target")).unwrap();
    fs::write(src.join("package.json"), r#"{"version":"0.4.1"}"#).unwrap();
    fs::write(src.join("bin/swarm.exe"), "windows-exe").unwrap();
    fs::write(src.join("rust/target/ignored"), "junk").unwrap();
    fs::write(src.join("README.md"), "hello").unwrap();

    let (id1, dir1, complete1) = ensure_plugin_copy(&src, &copies, None).unwrap();
    assert!(id1.starts_with("0.4.1+"));
    assert!(!complete1, "no Linux bin/swarm yet");
    assert!(!dir1.join("bin/swarm.exe").exists(), "generated exe excluded");
    assert!(!dir1.join("rust/target").exists(), "rust/target excluded");

    // Simulate 4 completed copies + 2 pending copies and verify bounded retention
    for i in 1..=4 {
        let d = copies.join(format!("0.4.{i}+aaa"));
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join(COMPLETE_MARKER), "{}").unwrap();
    }
    let mut pinned = HashSet::new();
    pinned.insert("0.4.1+aaa".to_string());
    let removed = prune_plugin_copies(&copies, &pinned);
    assert!(!removed.is_empty());
    assert!(copies.join("0.4.1+aaa").exists(), "pinned copy kept");

    // agy-complete flips pending record when bin/swarm exists
    fs::create_dir_all(dir1.join("bin")).unwrap();
    fs::write(dir1.join(".swarm-agy-pending"), r#"{"complete":false}"#).unwrap();
    fs::write(dir1.join("bin/swarm"), "#!/bin/sh\n").unwrap();
    assert!(complete_agy_registration(&dir1, &id1).unwrap());
    let rec = fs::read_to_string(dir1.join(".swarm-agy-pending")).unwrap();
    assert!(rec.contains("\"complete\": true"));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn derive_config_route_affinity_and_doctor_matrix() {
    let win_cfg = json!({
        "wsl": { "distro": "ubuntu", "treeRoot": "~/.swarm/.worktrees" },
        "claudePath": "C:\\Users\\u\\claude.exe",
        "notifyCmd": "node \"C:\\tools\\notify.mjs\""
    });
    let derived = derive_config(&win_cfg, "/home/u", "/mnt").unwrap();
    assert!(derived["wsl"].is_null());
    assert_eq!(derived["treeRoot"], "/home/u/.swarm/.worktrees");
    assert_eq!(derived["claudePath"], "/mnt/c/Users/u/claude.exe");
    assert!(derived["notifyCmd"].as_str().unwrap().contains("/mnt/c/tools/notify.mjs"));

    let env_ok = HashMap::from([("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string())]);
    assert!(should_forward("run", &win_cfg, "win32", &HashMap::new(), None).unwrap());
    assert!(!should_forward("run", &win_cfg, "win32", &HashMap::new(), Some("windows")).unwrap());
    assert!(should_forward("run", &win_cfg, "linux", &env_ok, None).unwrap());
    let env_bad = HashMap::from([("WSL_DISTRO_NAME".to_string(), "debian".to_string())]);
    assert!(should_forward("run", &win_cfg, "linux", &env_bad, None).is_err());

    let tmp = swarm_temp_dir("wsl-aff-").unwrap();
    fs::write(tmp.join("run.log"), "{}\n").unwrap();
    let aff = affinity_for(&tmp, Some("wsl"));
    assert!(aff.refusal.as_deref().is_some_and(|s| s.contains("windows")));
    let _ = fs::remove_dir_all(&tmp);

    let checks = run_doctor(&DoctorProbes {
        wsl_configured: true,
        distro: Some("ubuntu".to_string()),
        token_present: true,
        health_ok: true,
        health_version: Some("0.4.1".to_string()),
        expected_version: Some("0.4.1".to_string()),
        live_count: 1,
        copy_complete: true,
        launcher_present: true,
        agy_state: Some("complete".to_string()),
    });
    assert!(checks.iter().all(|c| c.ok));
}
