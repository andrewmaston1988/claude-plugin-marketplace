mod common;

use common::Install;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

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
    let status = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .status()
        .unwrap();
    if !status.success() {
        std::os::windows::fs::symlink_dir(target, link).unwrap();
    }
}

#[test]
fn state_dir_matches_canonicalization_across_links_and_relative_paths() {
    let install = Install::new();
    let root = physical(&install.0);
    let outside = root.join("elsewhere");
    fs::create_dir_all(&outside).unwrap();

    // Absolute explicit state dir.
    let abs_state = root.join("abs-state");
    fs::create_dir_all(&abs_state).unwrap();
    let got = swarm::paths::state_dir(&root, Some(abs_state.as_os_str().to_os_string())).unwrap();
    assert_eq!(slashed(&physical(&got)), slashed(&physical(&abs_state)));

    // Relative state dir resolved against plugin root, never cwd.
    let relative_state = root.join("relative-state");
    fs::create_dir_all(&relative_state).unwrap();
    let got_rel = swarm::paths::state_dir(&root, Some(OsStr::new("relative-state").to_os_string()))
        .unwrap();
    assert_eq!(slashed(&physical(&got_rel)), slashed(&physical(&relative_state)));

    // Symlink / junction state dir resolves to its physical target.
    let real_state = root.join("real-state");
    fs::create_dir_all(&real_state).unwrap();
    let linked_state = root.join("linked-state");
    directory_link(&real_state, &linked_state);
    let got_link =
        swarm::paths::state_dir(&root, Some(linked_state.as_os_str().to_os_string())).unwrap();
    assert_eq!(slashed(&physical(&got_link)), slashed(&physical(&real_state)));
}
