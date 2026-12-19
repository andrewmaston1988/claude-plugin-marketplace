mod common;

use common::{Install, run};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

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
        .arg("service")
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
