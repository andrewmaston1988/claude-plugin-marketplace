use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::clock;
use crate::fsx;
use crate::sha256::hex as sha256_hex;

const SKIPPED: &[&str] = &[".git", "node_modules"];
const GENERATED: &[&str] = &["bin/swarm", "bin/swarm.exe", "bin/.node-version"];

pub const COMPLETE_MARKER: &str = ".swarm-copy-complete";
pub const PENDING_MARKER: &str = ".swarm-copy-pending";

pub fn state_subtree(root: &Path, state_root: &Path) -> Option<String> {
    let abs_root = fs::canonicalize(root).ok()?;
    let abs_state = fs::canonicalize(state_root).ok()?;
    let rel = abs_state.strip_prefix(&abs_root).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    if s.is_empty() || s == "." {
        None
    } else {
        Some(s)
    }
}

pub fn generated(rel: &str, state_rel: Option<&str>) -> bool {
    if GENERATED.contains(&rel) {
        return true;
    }
    if let Some(after_bin) = rel.strip_prefix("bin/")
        && !after_bin.contains('/')
        && after_bin.contains(".part-")
    {
        return true;
    }
    if rel == "rust/target" || rel.starts_with("rust/target/") {
        return true;
    }
    state_rel.is_some_and(|sr| rel == sr || rel.starts_with(&format!("{sr}/")))
}

fn identity_lines(dir: &Path, prefix: &str, lines: &mut Vec<String>, state_rel: Option<&str>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if SKIPPED.contains(&name.as_str()) {
            continue;
        }
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if generated(&rel, state_rel) {
            continue;
        }
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            identity_lines(&path, &rel, lines, state_rel);
        } else if ft.is_file()
            && let Ok(meta) = fs::metadata(&path)
        {
            let mtime_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            lines.push(format!("{rel}\0{}\0{mtime_ms}\n", meta.len()));
        }
    }
}

/// Port of `pluginIdentity` (`src/wsl/plugin-copy-identity.mjs:46-50`).
pub fn plugin_identity(root: &Path, state_root: Option<&Path>) -> Result<String, String> {
    let pkg_raw = fs::read_to_string(root.join("package.json"))
        .map_err(|e| format!("read package.json: {e}"))?;
    let pkg: Value =
        serde_json::from_str(&pkg_raw).map_err(|e| format!("parse package.json: {e}"))?;
    let version = pkg
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(|| "package.json missing version".to_string())?;
    let sr = state_root.and_then(|s| state_subtree(root, s));
    let mut lines = Vec::new();
    identity_lines(root, "", &mut lines, sr.as_deref());
    lines.sort();
    let digest = sha256_hex(lines.concat().as_bytes());
    Ok(format!("{version}+{}", &digest[..12]))
}

fn copy_tree_filtered(
    src: &Path,
    dst: &Path,
    prefix: &str,
    state_rel: Option<&str>,
) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("mkdir {}: {e}", dst.display()))?;
    let entries = fs::read_dir(src).map_err(|e| format!("readdir {}: {e}", src.display()))?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if SKIPPED.contains(&name.as_str()) {
            continue;
        }
        let rel = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if generated(&rel, state_rel) {
            continue;
        }
        let s = entry.path();
        let d = dst.join(&name);
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            copy_tree_filtered(&s, &d, &rel, state_rel)?;
        } else if ft.is_file() {
            fs::copy(&s, &d).map_err(|e| format!("copy {} -> {}: {e}", s.display(), d.display()))?;
        }
    }
    Ok(())
}

pub fn has_executable_binary(copy_dir: &Path) -> bool {
    let bin = copy_dir.join("bin").join("swarm");
    let Ok(meta) = fs::metadata(&bin) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Ensure a versioned plugin copy exists at `<copies_root>/<identity>`, copying committed
/// files (excluding generated artifacts and state subtree). Marks complete only when an
/// executable `bin/swarm` exists; otherwise writes `.swarm-copy-pending`.
pub fn ensure_plugin_copy(
    src_root: &Path,
    copies_root: &Path,
    state_root: Option<&Path>,
) -> Result<(String, PathBuf, bool), String> {
    let identity = plugin_identity(src_root, state_root)?;
    if identity.is_empty()
        || identity == "."
        || identity == ".."
        || identity.contains('/')
        || identity.contains('\\')
        || identity.contains("..")
    {
        return Err(format!("invalid plugin copy identity: {identity}"));
    }
    let target = copies_root.join(&identity);
    let complete = target.join(COMPLETE_MARKER);
    if complete.exists() && has_executable_binary(&target) {
        return Ok((identity, target, true));
    }
    if target.join("package.json").exists() && has_executable_binary(&target) {
        let _ = fs::remove_file(target.join(PENDING_MARKER));
        let _ = fsx::write_text_atomic(
            &complete,
            &crate::json::to_pretty_js(&json!({
                "identity": identity,
                "at": clock::ms_to_iso(clock::now_ms()),
            })),
        );
        return Ok((identity, target, true));
    }
    let sr = state_root.and_then(|s| state_subtree(src_root, s));
    let _ = fs::remove_dir_all(&target);
    fs::create_dir_all(copies_root)
        .map_err(|e| format!("mkdir {}: {e}", copies_root.display()))?;
    let tmp = copies_root.join(format!(".tmp-{identity}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    if let Err(e) = copy_tree_filtered(src_root, &tmp, "", sr.as_deref()) {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_dir_all(&tmp);
        if !target.exists() {
            return Err(format!("rename copy: {e}"));
        }
    }
    let is_complete = has_executable_binary(&target);
    if is_complete {
        let _ = fs::remove_file(target.join(PENDING_MARKER));
        let _ = fsx::write_text_atomic(
            &complete,
            &crate::json::to_pretty_js(&json!({
                "identity": identity,
                "at": clock::ms_to_iso(clock::now_ms()),
            })),
        );
    } else {
        let _ = fsx::write_text_atomic(
            &target.join(PENDING_MARKER),
            &crate::json::to_pretty_js(&json!({
                "identity": identity,
                "at": clock::ms_to_iso(clock::now_ms()),
            })),
        );
    }
    Ok((identity, target, is_complete))
}

/// Bounded copy retention (`swarm-rust-fetch.md`): keeps `pinned` identities (unit copy,
/// synced identity, live process copies), the newest previous complete copy, and the newest
/// pending copy. Returns the identities removed.
pub fn prune_plugin_copies(copies_root: &Path, pinned: &HashSet<String>) -> Vec<String> {
    let Ok(entries) = fs::read_dir(copies_root) else {
        return Vec::new();
    };
    let mut complete_list: Vec<(String, PathBuf, i64)> = Vec::new();
    let mut pending_list: Vec<(String, PathBuf, i64)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let mtime = fsx::mtime_ms(&path).unwrap_or(0);
        if path.join(COMPLETE_MARKER).exists() {
            complete_list.push((name, path, mtime));
        } else {
            pending_list.push((name, path, mtime));
        }
    }
    complete_list.sort_by(|a, b| b.2.cmp(&a.2));
    pending_list.sort_by(|a, b| b.2.cmp(&a.2));

    let mut keep: HashSet<String> = pinned.clone();
    if let Some((newest_prev, _, _)) = complete_list.iter().find(|(n, _, _)| !keep.contains(n)) {
        keep.insert(newest_prev.clone());
    }
    if let Some((newest_pend, _, _)) = pending_list.first() {
        keep.insert(newest_pend.clone());
    }

    let mut removed = Vec::new();
    for (name, path, _) in complete_list.into_iter().chain(pending_list) {
        if keep.contains(&name) {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed.push(name);
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use std::fs;

    #[test]
    fn plugin_copy_redoes_incomplete_target_dir_lacking_complete_marker() {
        let tmp = swarm_temp_dir("pcopy-").unwrap();
        let src = tmp.join("src");
        let copies = tmp.join("copies");
        fs::create_dir_all(src.join("bin")).unwrap();
        fs::write(src.join("package.json"), r#"{"name":"swarm","version":"0.4.9"}"#).unwrap();
        fs::write(src.join("README.md"), "hello\n").unwrap();

        let (id, target, complete) = ensure_plugin_copy(&src, &copies, None).unwrap();
        assert!(!complete);
        assert!(target.join("README.md").exists());
        assert!(!target.join(COMPLETE_MARKER).exists());

        fs::remove_file(target.join("README.md")).unwrap();

        let (id2, target2, _) = ensure_plugin_copy(&src, &copies, None).unwrap();
        assert_eq!(id, id2);
        assert_eq!(target, target2);
        assert!(target2.join("README.md").exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn plugin_copy_repairs_complete_marker_with_missing_binary() {
        let tmp = swarm_temp_dir("pcopy-rep-").unwrap();
        let src = tmp.join("src");
        let copies = tmp.join("copies");
        fs::create_dir_all(src.join("bin")).unwrap();
        fs::write(src.join("package.json"), r#"{"name":"swarm","version":"0.4.9"}"#).unwrap();
        fs::write(src.join("README.md"), "hello\n").unwrap();

        let (_, target, _) = ensure_plugin_copy(&src, &copies, None).unwrap();
        fs::write(target.join(COMPLETE_MARKER), "{}").unwrap();
        fs::remove_file(target.join("README.md")).unwrap();

        let (_, target2, _) = ensure_plugin_copy(&src, &copies, None).unwrap();
        assert!(target2.join("README.md").exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn ensure_plugin_copy_refuses_version_path_traversal() {
        let tmp = swarm_temp_dir("pcopy-trav-").unwrap();
        let src = tmp.join("src");
        let copies = tmp.join("copies");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("package.json"), r#"{"name":"swarm","version":"../escape"}"#).unwrap();
        let res = ensure_plugin_copy(&src, &copies, None);
        assert!(res.is_err(), "path-traversal version must be refused; got: {res:?}");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn plugin_identity_excludes_bin_node_version() {
        assert!(generated("bin/.node-version", None), "bin/.node-version must be treated as generated");
    }
}
