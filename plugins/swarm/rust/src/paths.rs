use std::env;
use std::ffi::OsString;
use std::io;
use std::path::{Component, Path, PathBuf};

pub fn plugin_root(explicit: Option<OsString>) -> io::Result<PathBuf> {
    if let Some(root) = explicit {
        return normalize(Path::new(&root));
    }
    let executable = env::current_exe()?;
    let root = executable
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| io::Error::other("cannot resolve the plugin root; pass --plugin-root"))?;
    normalize(root)
}

pub fn state_dir(root: &Path, explicit: Option<OsString>) -> io::Result<PathBuf> {
    let state = explicit.or_else(|| env::var_os("SWARM_HOME").filter(|value| !value.is_empty()));
    let path = match state {
        Some(state) => root.join(state),
        None => home()?.join(".swarm"),
    };
    normalize(&path)
}

/// Canonical form shared by the plugin root and state root: the physical path
/// when the directory exists, otherwise the lexical absolute path; duplicate
/// separators collapsed, trailing separator trimmed.
pub fn normalize(path: &Path) -> io::Result<PathBuf> {
    let lexical = lexical_absolute(path)?;
    if lexical.is_dir() {
        if let Ok(physical) = lexical.canonicalize() {
            return Ok(clean(physical));
        }
    }
    Ok(lexical)
}

fn lexical_absolute(path: &Path) -> io::Result<PathBuf> {
    let mut normalized = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        match component {
            Component::ParentDir => {
                normalized.pop();
            }
            Component::CurDir => {}
            component => normalized.push(component),
        }
    }
    Ok(clean(normalized))
}

fn clean(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(text) = path.to_str() {
            let ordinary = if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
                Some(format!(r"\\{unc}"))
            } else {
                text.strip_prefix(r"\\?\").map(str::to_owned)
            };
            if let Some(ordinary) = ordinary {
                return PathBuf::from(ordinary);
            }
        }
    }
    path
}

pub fn is_plugin_relative(path: &Path) -> bool {
    let mut depth = 0;
    for component in path.components() {
        match component {
            Component::Normal(_) => depth += 1,
            Component::ParentDir if depth > 0 => depth -= 1,
            Component::CurDir => {}
            _ => return false,
        }
    }
    depth > 0
}

#[cfg(unix)]
pub fn state_env(path: &Path) -> OsString {
    path.as_os_str().to_owned()
}

#[cfg(windows)]
pub fn state_env(path: &Path) -> OsString {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let units: Vec<_> = path
        .as_os_str()
        .encode_wide()
        .map(|unit| {
            if unit == b'\\' as u16 {
                b'/' as u16
            } else {
                unit
            }
        })
        .collect();
    OsString::from_wide(&units)
}

pub fn install_key_path(root: &Path) -> Option<String> {
    let physical = root.canonicalize().ok()?;
    let text = physical.to_str()?;
    #[cfg(windows)]
    let text = {
        let ordinary = if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else {
            text.strip_prefix(r"\\?\").unwrap_or(text).to_owned()
        };
        ordinary.to_ascii_lowercase()
    };
    let text = text.replace('\\', "/");
    let mut normalized = String::new();
    for ch in text.chars() {
        if ch != '/' || !normalized.ends_with('/') {
            normalized.push(ch);
        }
    }
    normalized.truncate(normalized.trim_end_matches('/').len());
    Some(normalized)
}

#[cfg(unix)]
fn home() -> io::Result<PathBuf> {
    use std::ffi::{CStr, OsStr, c_char, c_int, c_uint};
    use std::os::unix::ffi::OsStrExt;
    use std::ptr;

    #[repr(C)]
    struct Passwd {
        name: *const c_char,
        password: *const c_char,
        uid: c_uint,
        gid: c_uint,
        #[cfg(target_os = "macos")]
        change: i64,
        #[cfg(target_os = "macos")]
        class: *const c_char,
        gecos: *const c_char,
        directory: *const c_char,
        shell: *const c_char,
        #[cfg(target_os = "macos")]
        expire: i64,
        #[cfg(target_os = "macos")]
        fields: c_int,
    }

    unsafe extern "C" {
        fn geteuid() -> c_uint;
        fn getpwuid_r(
            uid: c_uint,
            entry: *mut Passwd,
            buffer: *mut c_char,
            size: usize,
            result: *mut *mut Passwd,
        ) -> c_int;
    }

    if let Some(home) = env::var_os("HOME").filter(|value| !value.is_empty()) {
        return Ok(home.into());
    }

    let mut storage = vec![0u8; 1024];
    loop {
        let mut entry = std::mem::MaybeUninit::<Passwd>::uninit();
        let mut result = ptr::null_mut();
        let code = unsafe {
            getpwuid_r(
                geteuid(),
                entry.as_mut_ptr(),
                storage.as_mut_ptr().cast(),
                storage.len(),
                &mut result,
            )
        };
        if code == 34 && storage.len() < 1024 * 1024 {
            storage.resize(storage.len() * 2, 0);
            continue;
        }
        if code != 0 {
            return Err(io::Error::from_raw_os_error(code));
        }
        if !result.is_null() {
            let directory = unsafe { (*result).directory };
            if !directory.is_null() {
                let home = unsafe { CStr::from_ptr(directory) };
                return Ok(OsStr::from_bytes(home.to_bytes()).into());
            }
        }
        return Err(io::Error::other(
            "cannot resolve the account home; pass --state-dir",
        ));
    }
}

#[cfg(windows)]
fn home() -> io::Result<PathBuf> {
    if let Some(home) = env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        return Ok(home.into());
    }
    std::env::home_dir()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| io::Error::other("cannot resolve the user profile; pass --state-dir"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn temp_dir() -> PathBuf {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = env::temp_dir().join(format!(
            "swarm paths {} {}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        clean(dir.canonicalize().unwrap())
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

    fn remove_link(link: &Path) {
        #[cfg(unix)]
        fs::remove_file(link).unwrap();
        #[cfg(windows)]
        fs::remove_dir(link).unwrap();
    }

    #[test]
    fn normalize_collapses_duplicate_separators_and_parent_dirs() {
        let base = temp_dir();
        let expected = base.join("child");
        let doubled = format!("{}//missing//..//child//", base.to_str().unwrap());
        assert_eq!(normalize(Path::new(&doubled)).unwrap(), expected);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn normalize_resolves_an_existing_directory_link_to_its_physical_path() {
        let base = temp_dir();
        let real = base.join("real");
        fs::create_dir_all(&real).unwrap();
        let link = base.join("link");
        directory_link(&real, &link);
        assert_eq!(normalize(&link).unwrap(), real);
        remove_link(&link);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn state_dir_canonicalizes_explicit_paths() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        let absolute = base.join("absolute-state");
        let relative = plugin.join("relative-state");
        fs::create_dir_all(&absolute).unwrap();
        fs::create_dir_all(&relative).unwrap();
        assert_eq!(
            state_dir(&plugin, Some(absolute.clone().into_os_string())).unwrap(),
            absolute
        );
        assert_eq!(
            state_dir(&plugin, Some(OsString::from("relative-state"))).unwrap(),
            relative
        );
        let missing = plugin.join("missing-state");
        assert_eq!(
            state_dir(&plugin, Some(OsString::from("missing-state//"))).unwrap(),
            missing
        );
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn plugin_root_canonicalizes_explicit_links_and_parent_segments() {
        let base = temp_dir();
        let plugin = base.join("plugin");
        fs::create_dir_all(plugin.join("bin")).unwrap();
        let link = base.join("plugin-link");
        directory_link(&plugin, &link);
        assert_eq!(
            plugin_root(Some(link.into_os_string())).unwrap(),
            plugin
        );
        assert_eq!(
            plugin_root(Some(plugin.join("bin").join("..").into_os_string())).unwrap(),
            plugin
        );
        remove_link(&base.join("plugin-link"));
        fs::remove_dir_all(&base).unwrap();
    }
}
