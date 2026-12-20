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
        Some(state) => state_path(root, &state),
        None => home()?.join(".swarm"),
    };
    normalize(&path)
}

/// One rule for every state value: `Path::is_absolute()` on the *raw* value decides
/// only the fully qualified case; `\state`, `/mnt/c/state` and `C:sw` are anchored
/// beneath the plugin root, never the caller's current drive or working directory.
/// Separator normalization runs after that decision.
fn state_path(root: &Path, raw: &std::ffi::OsStr) -> PathBuf {
    if Path::new(raw).is_absolute() {
        return PathBuf::from(slashed(raw));
    }
    let anchored = PathBuf::from(slashed(raw));
    let mut remainder = PathBuf::new();
    for component in anchored.components() {
        match component {
            // Drop a leading separator and, on Windows, a non-qualified `X:`
            // disk prefix, so a drive-relative `C:sw` keeps no prefix and no
            // current-directory dependency.
            Component::RootDir | Component::CurDir | Component::Prefix(_) => {}
            component => remainder.push(component),
        }
    }
    root.join(remainder)
}

/// `\` → `/` without touching another byte, so non-UTF-8 POSIX names survive.
#[cfg(unix)]
fn slashed(value: &std::ffi::OsStr) -> OsString {
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    OsString::from_vec(
        value
            .as_bytes()
            .iter()
            .map(|&byte| if byte == b'\\' { b'/' } else { byte })
            .collect(),
    )
}

#[cfg(windows)]
fn slashed(value: &std::ffi::OsStr) -> OsString {
    state_env(Path::new(value))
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

pub fn clean(path: PathBuf) -> PathBuf {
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

/// Normalize any path string to forward slashes with trailing slashes trimmed.
pub fn slash_trim(path: &str) -> String {
    path.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string()
}

/// Resolve a path to an absolute path with any Windows `\\?\` prefix stripped.
pub fn clean_absolute(path: &Path) -> PathBuf {
    clean(std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf()))
}

/// Resolve `target` relative to `base` (equivalent to Node's `path.resolve(base, target)`).
pub fn resolve_from(base: &Path, target: &str) -> PathBuf {
    #[cfg(unix)]
    let mapped_target;
    #[cfg(unix)]
    let target = if crate::wsl::paths::is_windows_path(target) {
        mapped_target = crate::wsl::paths::win_to_wsl(target, "/mnt");
        mapped_target.as_str()
    } else {
        target
    };
    let t = Path::new(target);
    let joined = if t.is_absolute() {
        t.to_path_buf()
    } else {
        base.join(t)
    };
    lexical_absolute(&joined).unwrap_or_else(|_| clean_absolute(&joined))
}

/// Port of `sanitiseRef` (`src/worktree.mjs:35-41`): maps every git ref-illegal
/// sequence (`~^:?*[\` whitespace, `..+`, `@{`, trailing `.lock`/`.`) to `-`.
pub fn sanitise_ref(name: &str) -> String {
    let mut s = String::with_capacity(name.len());
    for ch in name.chars() {
        if matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\') || ch.is_whitespace() {
            s.push('-');
        } else {
            s.push(ch);
        }
    }
    // Collapse runs of two or more dots to a single '-'.
    let mut out = String::with_capacity(s.len());
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '.' && i + 1 < chars.len() && chars[i + 1] == '.' {
            out.push('-');
            while i < chars.len() && chars[i] == '.' {
                i += 1;
            }
        } else if chars[i] == '@' && i + 1 < chars.len() && chars[i + 1] == '{' {
            out.push('-');
            i += 2;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    if let Some(stem) = out.strip_suffix(".lock") {
        format!("{stem}-")
    } else if let Some(stem) = out.strip_suffix('.') {
        format!("{stem}-")
    } else {
        out
    }
}

/// Port of `runScopeKey` (`src/worktree.mjs:410-413`): 12 hex of sha1 over resolved path.
pub fn run_scope_key(dir: &Path) -> String {
    let resolved = lexical_absolute(dir).unwrap_or_else(|_| clean_absolute(dir));
    let text = resolved.to_string_lossy();
    #[cfg(windows)]
    let input = text.to_ascii_lowercase();
    #[cfg(not(windows))]
    let input = text.into_owned();
    let hex = crate::sha1::hex(input.as_bytes());
    hex[..12].to_string()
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
    let physical = clean(root.canonicalize().ok()?);
    let text = physical.to_str()?;
    #[cfg(windows)]
    let text = text.to_ascii_lowercase();
    Some(stored_path(&text))
}

/// The one normalized spelling hashed into the install key: `\` → `/`, repeated
/// separators collapsed (a leading `//` UNC marker kept), and trailing
/// separators stripped only while a non-root component remains, so `/` and
/// `X:/` keep their separator and joining `fetch/<key>` onto a root never
/// yields a relative path.
fn stored_path(value: &str) -> String {
    let slashed = value.replace('\\', "/");
    let (unc, rest) = match slashed.strip_prefix("//") {
        Some(rest) => ("//", rest),
        None => ("", slashed.as_str()),
    };
    let mut text = String::from(unc);
    let mut after_separator = false;
    for character in rest.chars() {
        if character == '/' {
            if after_separator {
                continue;
            }
            after_separator = true;
        } else {
            after_separator = false;
        }
        text.push(character);
    }
    while text.ends_with('/') && !is_root(&text) {
        text.pop();
    }
    if text.is_empty() {
        return "/".into();
    }
    text
}

/// `/` and `X:/` are roots: their separator is part of the spelling, not a
/// trailing separator to strip.
fn is_root(text: &str) -> bool {
    let bytes = text.as_bytes();
    text == "/"
        || bytes.len() == 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && bytes[2] == b'/'
}

#[cfg(unix)]
pub fn home() -> io::Result<PathBuf> {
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
pub fn home() -> io::Result<PathBuf> {
    if let Some(home) = env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        return Ok(home.into());
    }
    std::env::home_dir()
        .filter(|path| !path.as_os_str().is_empty())
        .ok_or_else(|| io::Error::other("cannot resolve the user profile; pass --state-dir"))
}

#[cfg(test)]
#[path = "paths_tests.rs"]
mod tests;
