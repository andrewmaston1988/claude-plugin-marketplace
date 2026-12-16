use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

struct Install(PathBuf);

impl Install {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::temp_dir().join(format!(
            "swarm launcher {} {}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::create_dir(root.join("path")).unwrap();
        Self(if cfg!(unix) {
            root.canonicalize().unwrap()
        } else {
            root
        })
    }

    fn launcher(&self) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_swarm"));
        command
            .env("PATH", self.0.join("path"))
            .env("SWARM_HOME", "local/../state")
            .env_remove("SWARM_LEAF")
            .env_remove("SWARM_LEAF_GUARD");
        command
    }

    fn hook(&self, event: &str, host: &str, posture: &str) -> Command {
        let mut command = self.launcher();
        command
            .args([
                "hook",
                "--event",
                event,
                "--host",
                host,
                "--on-missing-node",
                posture,
            ])
            .arg("--plugin-root")
            .arg(&self.0)
            .args(["./hooks/agy-hook.mjs", "./hooks/inner.mjs"]);
        command
    }

    #[cfg(not(windows))]
    fn node(&self, version: &str) {
        use std::os::unix::fs::PermissionsExt;
        let node = self.0.join("path/node");
        fs::write(
            &node,
            format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then\n  printf x >> \"$SWARM_HOME/probes\"\n  printf '%s\\n' '{version}'\n  exit 0\nfi\nprintf '%s\\n' \"$PWD\" \"$SWARM_HOME\" \"$@\"\n/bin/cat\nprintf '\\377err' >&2\nexit 37\n"
            ),
        )
        .unwrap();
        fs::set_permissions(node, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(self.0.join("state")).unwrap();
    }

    #[cfg(windows)]
    fn node(&self, version: &str) {
        let source = self.0.join("node-stub.rs");
        fs::write(
            &source,
            format!(
                "fn main() {{\n    let args: Vec<String> = std::env::args().collect();\n    if args.get(1).map(String::as_str) == Some(\"--version\") {{\n        println!(\"{version}\");\n        return;\n    }}\n    println!(\"{{}}\", std::env::var(\"SWARM_HOME\").unwrap_or_default());\n}}\n"
            ),
        )
        .unwrap();
        let rustc = std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
        let status = Command::new(rustc)
            .arg("--edition=2021")
            .arg("-o")
            .arg(self.0.join("path/node.exe"))
            .arg(&source)
            .status()
            .unwrap();
        assert!(status.success(), "failed to compile the Windows node stub");
    }
}

impl Drop for Install {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run(mut command: Command, payload: &[u8]) -> Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = child.stdin.take().unwrap().write_all(payload);
    child.wait_with_output().unwrap()
}

fn decision(host: &str, stdout: &[u8]) -> Value {
    if stdout.is_empty() {
        return json!("allow");
    }
    let value: Value = serde_json::from_slice(stdout).unwrap();
    if host == "antigravity" {
        value["decision"].clone()
    } else {
        value["hookSpecificOutput"]["permissionDecision"].clone()
    }
}

#[test]
fn shared_alias_fixture() {
    let install = Install::new();
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/bang-alias-cases.json")).unwrap();
    let mut mismatches = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let host = case["host"].as_str().unwrap();
        let mut hook = install.hook("PreToolUse", host, "deny");
        hook.env("SWARM_LEAF", "1");
        let output = run(hook, case["stdin"].as_str().unwrap().as_bytes());
        if !output.status.success() || decision(host, &output.stdout) != case["verdict"] {
            mismatches.push(case["name"].as_str().unwrap());
        }
    }
    assert!(
        mismatches.is_empty(),
        "alias verdict mismatches {mismatches:?}"
    );
}

#[test]
fn missing_runtime_host_answers() {
    let install = Install::new();
    let mut cli = install.launcher();
    cli.arg("--plugin-root").arg(&install.0).arg("status");
    let output = run(cli, b"");
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("Node 22 or later"));

    for (event, expected) in [
        ("PreToolUse", json!({"decision": "allow"})),
        ("PostToolUse", json!({})),
        ("SessionStart", json!({})),
        ("Stop", json!({"decision": "allow"})),
    ] {
        let output = run(install.hook(event, "antigravity", "allow"), b"");
        assert!(output.status.success());
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            expected
        );
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert_eq!(stderr.lines().count(), 1);
        assert!(stderr.contains("Node 22 or later"));
    }

    for (leaf, guard) in [(false, Some("guard")), (true, None), (true, Some("guard"))] {
        let mut hook = install.hook("PreToolUse", "claude", "deny");
        hook.env("SWARM_LEAF", if leaf { "1" } else { "0" });
        if let Some(guard) = guard {
            hook.env("SWARM_LEAF_GUARD", guard);
        }
        let output = run(hook, b"{}");
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        if leaf && guard.is_some() {
            let value: Value = serde_json::from_slice(&output.stdout).unwrap();
            let deny = &value["hookSpecificOutput"];
            assert_eq!(deny["hookEventName"], "PreToolUse");
            assert_eq!(deny["permissionDecision"], "deny");
            let reason = deny["permissionDecisionReason"].as_str().unwrap();
            assert!(reason.contains("Node 22 or later") && reason.contains("guard"));
        } else {
            assert!(output.stdout.is_empty());
        }
    }
}

#[cfg(unix)]
#[test]
fn forwards_hook_and_cli_byte_for_byte() {
    let install = Install::new();
    install.node("v22.0.0");
    let state = install.0.join("state");
    let mut cli = install.launcher();
    cli.arg("--plugin-root")
        .arg(&install.0)
        .arg("--state-dir")
        .arg(&state)
        .args(["dispatch", "--state-dir", "engine flag"])
        .current_dir(&install.0);
    for (command, target, args) in [
        (
            cli,
            "scripts/swarm.mjs",
            "dispatch\n--state-dir\nengine flag",
        ),
        (
            install.hook("PreToolUse", "antigravity", "deny"),
            "hooks/agy-hook.mjs",
            "./hooks/inner.mjs",
        ),
    ] {
        let output = run(command, b"\0\xff\r\n");
        assert_eq!(output.status.code(), Some(37));
        assert_eq!(output.stderr, b"\xfferr");
        let mut expected = format!(
            "{}\n{}\n{}\n{args}\n",
            install.0.canonicalize().unwrap().display(),
            state.display(),
            install.0.join(target).display()
        )
        .into_bytes();
        expected.extend(b"\0\xff\r\n");
        assert_eq!(output.stdout, expected);
    }
    assert_eq!(fs::read(state.join("probes")).unwrap(), b"x");
}

#[cfg(unix)]
#[test]
fn corrupt_and_concurrent_stamps_reprobe() {
    let install = Install::new();
    install.node("v22.0.0");
    let stamp = install.0.join("bin/.node-version");
    let probe_log = install.0.join("state/probes");
    let hook = || install.hook("PostToolUse", "claude", "allow");
    for bad in [
        "",
        "{",
        "null",
        "{\"path\":\"wrong\",\"mtime\":0,\"version\":\"v20.0.0\"}",
    ] {
        fs::write(&stamp, bad).unwrap();
        assert_eq!(run(hook(), b"").status.code(), Some(37));
    }
    assert_eq!(fs::read(&probe_log).unwrap(), b"xxxx");
    fs::remove_file(&stamp).unwrap();
    std::thread::scope(|scope| {
        let calls: Vec<_> = (0..12)
            .map(|_| scope.spawn(|| run(hook(), b"").status.code()))
            .collect();
        for call in calls {
            assert_eq!(call.join().unwrap(), Some(37));
        }
    });
    let before = fs::read(&probe_log).unwrap();
    assert_eq!(run(hook(), b"").status.code(), Some(37));
    assert_eq!(fs::read(&probe_log).unwrap(), before);
    assert_eq!(fs::read_dir(stamp.parent().unwrap()).unwrap().count(), 1);
    install.node("v20.9.0");
    let output = run(hook(), b"");
    assert!(output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("Node 22 or later"));
}

#[cfg(unix)]
#[test]
fn uses_state_stamp_when_plugin_bin_cannot_hold_one() {
    let install = Install::new();
    install.node("v22.0.0");
    fs::remove_dir(install.0.join("bin")).unwrap();
    fs::write(install.0.join("bin"), b"unwritable stamp parent").unwrap();
    for _ in 0..2 {
        let output = run(install.hook("PreToolUse", "claude", "deny"), b"");
        assert_eq!(output.status.code(), Some(37));
    }
    assert_eq!(fs::read(install.0.join("state/probes")).unwrap(), b"x");
    let mut stamp_dir = fs::read_dir(install.0.join("state/node")).unwrap();
    let stamp = stamp_dir.next().unwrap().unwrap();
    let name = stamp.file_name();
    let name = name.to_str().unwrap();
    assert_eq!(name.len(), 12);
    assert!(name.bytes().all(|b| b.is_ascii_hexdigit()));
    assert!(stamp_dir.next().is_none());
}

#[cfg(not(windows))]
#[test]
fn resolves_home_state_root() {
    let install = Install::new();
    install.node("v22.0.0");
    let launcher = install.0.join("bin/swarm");
    fs::copy(env!("CARGO_BIN_EXE_swarm"), &launcher).unwrap();
    let home = install.0.join("profile");
    fs::create_dir_all(&home).unwrap();

    let mut command = Command::new(launcher);
    command
        .env("PATH", install.0.join("path"))
        .env("HOME", &home)
        .env_remove("SWARM_HOME")
        .arg("status");
    let output = run(command, b"");
    assert_eq!(output.status.code(), Some(37));
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(
        stdout.lines().nth(1).unwrap(),
        format!("{}/.swarm", home.display())
    );
}

#[cfg(windows)]
#[test]
fn resolves_userprofile_state_root() {
    let install = Install::new();
    install.node("v22.0.0");
    let launcher = install.0.join("bin/swarm.exe");
    fs::copy(env!("CARGO_BIN_EXE_swarm"), &launcher).unwrap();
    let profile = install.0.join("profile");
    fs::create_dir_all(&profile).unwrap();

    let mut command = Command::new(launcher);
    command
        .env("PATH", install.0.join("path"))
        .env("USERPROFILE", &profile)
        .env_remove("HOME")
        .env_remove("SWARM_HOME")
        .arg("status");
    let output = run(command, b"");
    assert!(output.status.success(), "{output:?}");
    let stdout = String::from_utf8(output.stdout).unwrap();
    let expected = format!("{}/.swarm", profile.display()).replace('\\', "/");
    assert_eq!(stdout.lines().next().unwrap(), expected);
}

fn physical(path: &Path) -> PathBuf {
    let canonical = fs::canonicalize(path).unwrap();
    #[cfg(windows)]
    {
        let text = canonical.to_str().unwrap();
        if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{unc}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    canonical
}

fn slashed(path: &Path) -> String {
    path.to_str().unwrap().replace('\\', "/")
}

#[cfg(unix)]
fn directory_link(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

#[cfg(windows)]
fn directory_link(target: &Path, link: &Path) {
    // A junction needs no elevation and canonicalize() resolves it like a symlink.
    let status = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .status()
        .unwrap();
    if !status.success() {
        std::os::windows::fs::symlink_dir(target, link).unwrap();
    }
}

/// Runs the launcher's CLI forwarding form and returns the SWARM_HOME the
/// forwarded node process received.
fn forwarded_state(
    install: &Install,
    plugin_arg: &Path,
    cwd: &Path,
    set: &[(&str, &str)],
) -> String {
    let mut command = Command::new(env!("CARGO_BIN_EXE_swarm"));
    command
        .arg("--plugin-root")
        .arg(plugin_arg)
        .arg("status")
        .env("PATH", install.0.join("path"))
        .current_dir(cwd);
    for name in ["SWARM_HOME", "HOME", "USERPROFILE", "SWARM_LEAF", "SWARM_LEAF_GUARD"] {
        command.env_remove(name);
    }
    for (name, value) in set {
        command.env(name, value);
    }
    let output = run(command, b"");
    #[cfg(unix)]
    assert_eq!(
        output.status.code(),
        Some(37),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    #[cfg(windows)]
    assert!(
        output.status.success(),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8(output.stdout).unwrap();
    #[cfg(unix)]
    {
        stdout.lines().nth(1).unwrap().to_owned()
    }
    #[cfg(windows)]
    {
        stdout.lines().next().unwrap().to_owned()
    }
}

#[test]
fn forwarded_state_matches_wrapper_canonicalization() {
    let install = Install::new();
    install.node("v22.0.0");
    let root = physical(&install.0);
    let outside = root.join("elsewhere");
    fs::create_dir_all(&outside).unwrap();

    // Absolute SWARM_HOME.
    let abs_state = root.join("abs-state");
    fs::create_dir_all(&abs_state).unwrap();
    assert_eq!(
        forwarded_state(
            &install,
            &root,
            &outside,
            &[("SWARM_HOME", abs_state.to_str().unwrap())]
        ),
        slashed(&physical(&abs_state))
    );

    // Relative SWARM_HOME resolved against the plugin root, never the cwd.
    let relative_state = root.join("relative-state");
    fs::create_dir_all(&relative_state).unwrap();
    let root_via_parent = root.join("bin").join("..");
    assert_eq!(
        forwarded_state(
            &install,
            &root_via_parent,
            &outside,
            &[("SWARM_HOME", "relative-state")]
        ),
        slashed(&physical(&relative_state))
    );

    // SWARM_HOME reached through a symlink/junction names the physical directory.
    let real_state = root.join("real-state");
    fs::create_dir_all(&real_state).unwrap();
    let state_link = root.join("linked-state");
    directory_link(&real_state, &state_link);
    assert_eq!(
        forwarded_state(
            &install,
            &root,
            &outside,
            &[("SWARM_HOME", state_link.to_str().unwrap())]
        ),
        slashed(&physical(&real_state))
    );

    // A plugin root reached through a symlink/junction resolves the relative
    // SWARM_HOME against the physical root.
    let root_link = outside.join("plugin-link");
    directory_link(&root, &root_link);
    assert_eq!(
        forwarded_state(
            &install,
            &root_link,
            &outside,
            &[("SWARM_HOME", "relative-state")]
        ),
        slashed(&physical(&relative_state))
    );

    // Trailing and doubled separators collapse.
    let missing = root.join("missing-state");
    let doubled = format!("{}//sub//", missing.to_str().unwrap());
    assert_eq!(
        forwarded_state(&install, &root, &outside, &[("SWARM_HOME", &doubled)]),
        slashed(&missing.join("sub"))
    );

    // Unset SWARM_HOME falls back to the platform home plus /.swarm.
    let profile = root.join("profile");
    fs::create_dir_all(&profile).unwrap();
    let home_var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    assert_eq!(
        forwarded_state(
            &install,
            &root,
            &outside,
            &[(home_var, profile.to_str().unwrap())]
        ),
        slashed(&profile.join(".swarm"))
    );
}

#[cfg(unix)]
#[test]
fn resolves_self_location_and_account_home() {
    let install = Install::new();
    install.node("v22.0.0");
    let launcher = install.0.join("bin/swarm");
    fs::copy(env!("CARGO_BIN_EXE_swarm"), &launcher).unwrap();
    let expected_home = Command::new("/bin/bash")
        .args(["--noprofile", "--norc", "-c", "printf %s ~"])
        .env_remove("HOME")
        .output()
        .unwrap();
    let expected_home = std::str::from_utf8(&expected_home.stdout).unwrap();
    assert!(expected_home.starts_with('/'));

    let mut command = Command::new(launcher);
    command
        .env("PATH", install.0.join("path"))
        .env_remove("HOME")
        .env_remove("SWARM_HOME")
        .arg("status");
    let output = run(command, b"");
    assert_eq!(output.status.code(), Some(37));
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert_eq!(
        stdout.lines().nth(1).unwrap(),
        format!("{expected_home}/.swarm")
    );
    assert_eq!(
        stdout.lines().nth(2).unwrap(),
        install.0.join("scripts/swarm.mjs").to_str().unwrap()
    );
}
