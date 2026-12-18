mod common;

use common::{Install, run};
use serde_json::json;
use std::fs;
use std::path::Path;
use std::process::Command;

#[test]
fn usage_and_unknown_commands_run_without_node() {
    let install = Install::new();
    let expected = format!("{}\n", include_str!("../../scripts/usage.txt").trim_end());
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();

    for args in [vec![], vec!["--version"], vec!["frobnicate"]] {
        let mut cmd = install.launcher();
        cmd.arg("--plugin-root").arg(plugin_root).args(&args);
        let out = run(cmd, b"");
        assert_eq!(out.status.code(), Some(1), "{args:?}");
        assert!(out.stdout.is_empty(), "{args:?}");
        assert_eq!(String::from_utf8(out.stderr).unwrap(), expected, "{args:?}");
    }
}

#[test]
fn list_empty_populated_collision_unreadable_and_utf16_without_node() {
    let install = Install::new();
    let cwd = install.0.join("proj");
    let state = install.0.join("state");
    fs::create_dir_all(&cwd).unwrap();
    fs::create_dir_all(&state).unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();

    // Empty listing.
    let mut empty = install.launcher();
    empty
        .arg("--plugin-root")
        .arg(plugin_root)
        .arg("--state-dir")
        .arg(&state)
        .arg("list")
        .current_dir(&cwd);
    let out = run(empty, b"");
    assert!(out.status.success());
    assert!(
        String::from_utf8(out.stdout)
            .unwrap()
            .contains("no saved manifests")
    );

    // Populate local + global, collision, unreadable, non-ASCII UTF-16 order (U+1F600 < U+E000 in UTF-16, reversed in UTF-8), and a non-JSON multibyte file.
    Install::write_file(
        &cwd,
        ".swarm/manifests/shared.json",
        &json!({ "goal": "local copy" }).to_string(),
    );
    Install::write_file(
        &state,
        "manifests/shared.json",
        &json!({ "goal": "global copy" }).to_string(),
    );
    Install::write_file(&cwd, ".swarm/manifests/broken.json", "{not json");
    Install::write_file(&cwd, ".swarm/manifests/café.txt", "ignored");
    Install::write_file(
        &state,
        "manifests/alpha.json",
        &json!({ "goal": "first" }).to_string(),
    );
    Install::write_file(
        &state,
        "manifests/\u{E000}-bmp.json",
        &json!({ "goal": "bmp" }).to_string(),
    );
    Install::write_file(
        &state,
        "manifests/\u{1F600}-astral.json",
        &json!({ "goal": "astral" }).to_string(),
    );

    let mut populated = install.launcher();
    populated
        .arg("--plugin-root")
        .arg(plugin_root)
        .arg("--state-dir")
        .arg(&state)
        .arg("list")
        .current_dir(&cwd);
    let out = run(populated, b"");
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 6, "{text}");
    assert!(lines[0].starts_with("alpha  (global)  first — "), "{}", lines[0]);
    assert!(lines[1].starts_with("broken  (local)  (unreadable) — "), "{}", lines[1]);
    assert!(lines[2].starts_with("⚠ collision: shared  (global)  global copy — "), "{}", lines[2]);
    assert!(lines[3].starts_with("⚠ collision: shared  (local)  local copy — "), "{}", lines[3]);
    assert!(lines[4].starts_with("\u{1F600}-astral  (global)  astral — "), "{}", lines[4]);
    assert!(lines[5].starts_with("\u{E000}-bmp  (global)  bmp — "), "{}", lines[5]);
}

#[test]
fn install_and_resolver_copy_route_without_node_and_follow_sha_bump() {
    let install = Install::new();
    let home = install.0.join("fake-home");
    let state = install.0.join("state");
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&state).unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();

    let mut cmd = install.launcher();
    cmd.arg("--plugin-root")
        .arg(plugin_root)
        .arg("--state-dir")
        .arg(&state)
        .arg("install")
        .env("HOME", &home)
        .env("USERPROFILE", &home);
    let out = run(cmd, b"");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(stdout.contains("install: wrote "));
    assert!(stdout.contains("~/.local/bin"));

    let user_bin = home.join(".local").join("bin");
    let resolver = user_bin.join(if cfg!(windows) {
        "swarm-resolver.exe"
    } else {
        "swarm-resolver"
    });
    let bash_shim = user_bin.join("swarm");
    assert!(resolver.exists());
    assert!(bash_shim.exists());
    let bash_text = fs::read_to_string(&bash_shim).unwrap();
    assert!(bash_text.starts_with("#!/usr/bin/env bash\n"));
    assert!(!bash_text.contains('\r'));
    assert!(bash_text.contains("bin/swarm.mjs \"$@\""));

    #[cfg(windows)]
    {
        let cmd_shim = user_bin.join("swarm.cmd");
        assert!(cmd_shim.exists());
        let cmd_text = fs::read_to_string(&cmd_shim).unwrap();
        assert!(cmd_text.starts_with("@echo off\r\n"));
        assert!(cmd_text.contains("\"%~dp0swarm-resolver.exe\" bin/swarm.mjs %*\r\n"));
    }

    // Second install is idempotent and reports refreshed.
    let mut cmd2 = install.launcher();
    cmd2.arg("--plugin-root")
        .arg(plugin_root)
        .arg("--state-dir")
        .arg(&state)
        .arg("install")
        .env("HOME", &home)
        .env("USERPROFILE", &home);
    let out2 = run(cmd2, b"");
    assert!(out2.status.success());
    assert!(String::from_utf8(out2.stdout).unwrap().contains("install: refreshed "));

    // Fixture install with a copy of the native binary at bin/swarm[.exe].
    let fake_install = install.0.join("plugin-v1");
    let bin_name = if cfg!(windows) { "swarm.exe" } else { "swarm" };
    fs::create_dir_all(fake_install.join("bin")).unwrap();
    fs::copy(env!("CARGO_BIN_EXE_swarm"), fake_install.join("bin").join(bin_name)).unwrap();
    let reg = install.0.join("installed_plugins.json");
    Install::write_file(
        &install.0,
        "installed_plugins.json",
        &json!({
            "plugins": {
                "swarm@andrewmaston1988-claude-plugins": [
                    { "scope": "user", "installPath": fake_install, "lastUpdated": "2026-12-17T00:00:00Z" }
                ]
            }
        })
        .to_string(),
    );

    // Invoking the installed swarm-resolver[.exe] copy directly with `bin/swarm.mjs list`
    // routes via argv[0] stem into resolver mode and runs `list` with ZERO Node on PATH.
    let mut res_cmd = Command::new(&resolver);
    res_cmd
        .args(["bin/swarm.mjs", "list"])
        .env("PATH", install.0.join("path"))
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("SWARM_HOME", &state)
        .env("SWARM_PLUGIN_REGISTRY", &reg)
        .current_dir(&home);
    let res_out = run(res_cmd, b"");
    assert!(res_out.status.success(), "{}", String::from_utf8_lossy(&res_out.stderr));
    assert!(String::from_utf8(res_out.stdout).unwrap().contains("no saved manifests"));
}

#[test]
fn resolver_missing_registry_reports_diagnostic() {
    let install = Install::new();
    let home = install.0.join("empty-home");
    fs::create_dir_all(&home).unwrap();
    let missing_reg = install.0.join("absent.json");
    let mut cmd = install.launcher();
    cmd.args(["resolve", "bin/swarm.mjs", "list"])
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("SWARM_PLUGIN_REGISTRY", &missing_reg);
    let out = run(cmd, b"");
    assert_eq!(out.status.code(), Some(1));
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(err.contains("not installed") && err.contains("/reload-plugins"), "{err}");
}
