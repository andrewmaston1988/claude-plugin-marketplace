use std::env;
use std::ffi::OsString;
use std::io;
use std::path::{Component, Path, PathBuf};

pub fn plugin_root(explicit: Option<OsString>) -> io::Result<PathBuf> {
    if let Some(root) = explicit {
        return normalize(Path::new(&root));
    }
    let executable = env::current_exe()?;
    executable
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .ok_or_else(|| io::Error::other("cannot resolve the plugin root; pass --plugin-root"))
}

pub fn state_dir(root: &Path, explicit: Option<OsString>) -> io::Result<PathBuf> {
    let state = explicit.or_else(|| env::var_os("SWARM_HOME").filter(|value| !value.is_empty()));
    let path = match state {
        Some(state) => root.join(state),
        None => home()?.join(".swarm"),
    };
    normalize(&path)
}

pub fn normalize(path: &Path) -> io::Result<PathBuf> {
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
    Ok(normalized)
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
