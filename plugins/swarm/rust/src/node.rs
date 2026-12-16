use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, Metadata, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::paths;

pub fn resolve(root: &Path, state: &Path, state_env: &OsStr) -> Option<PathBuf> {
    let (node, metadata) = on_path()?;
    let primary = root.join("bin/.node-version");
    let key = StampKey::new(&node, &metadata);
    if let Some(version) = key.as_ref().and_then(|key| key.read(&primary)) {
        return (version >= 22).then_some(node);
    }

    let secondary = || {
        let install = paths::install_key_path(root)?;
        Some(
            state
                .join("node")
                .join(crate::sha256::prefix(install.as_bytes())),
        )
    };
    // A present but invalid primary stamp must be reprobed, even if a fallback exists.
    if !primary.exists() {
        if let Some(version) = key.as_ref().and_then(|key| key.read(&secondary()?)) {
            return (version >= 22).then_some(node);
        }
    }

    let output = Command::new(&node)
        .arg("--version")
        .env("SWARM_HOME", state_env)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let version = std::str::from_utf8(&output.stdout).ok()?.trim();
    let major = major_version(version)?;
    if let Some(key) = key {
        if key.write(&primary, version).is_err() {
            if let Some(path) = secondary() {
                if let Some(parent) = path.parent() {
                    let _ = fs::create_dir_all(parent);
                    let _ = key.write(&path, version);
                }
            }
        }
    }
    (major >= 22).then_some(node)
}

fn on_path() -> Option<(PathBuf, Metadata)> {
    let path = env::var_os("PATH")?;
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    env::split_paths(&path).find_map(|directory| {
        let candidate = std::path::absolute(directory.join(name)).ok()?;
        let metadata = candidate.metadata().ok()?;
        if !metadata.is_file() {
            return None;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if metadata.permissions().mode() & 0o111 == 0 {
                return None;
            }
        }
        Some((candidate, metadata))
    })
}

fn major_version(version: &str) -> Option<u32> {
    let version = version.strip_prefix('v')?;
    let (numbers, suffix) = version
        .split_once(['-', '+'])
        .map_or((version, None), |(numbers, tail)| (numbers, Some(tail)));
    if suffix.is_some_and(|tail| {
        tail.is_empty()
            || !tail
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
    }) {
        return None;
    }
    let mut fields = numbers.split('.');
    let mut number = || {
        let field = fields.next()?;
        if !field.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        field.parse::<u32>().ok()
    };
    let major = number()?;
    number()?;
    number()?;
    fields.next().is_none().then_some(major)
}

struct StampKey {
    path: OsString,
    mtime: i128,
}

impl StampKey {
    fn new(path: &Path, metadata: &Metadata) -> Option<Self> {
        let modified = metadata.modified().ok()?;
        let mtime = match modified.duration_since(UNIX_EPOCH) {
            Ok(elapsed) => elapsed.as_nanos() as i128,
            Err(error) => -(error.duration().as_nanos() as i128),
        };
        Some(Self {
            path: paths::state_env(path),
            mtime,
        })
    }

    fn read(&self, stamp: &Path) -> Option<u32> {
        let frame = fs::read_to_string(stamp).ok()?;
        let mut fields = frame.strip_suffix('\n')?.split('\n');
        let (path, mtime, version) = (fields.next()?, fields.next()?, fields.next()?);
        if fields.next().is_some() || self.path != path || mtime.parse::<i128>().ok()? != self.mtime
        {
            return None;
        }
        major_version(version)
    }

    fn write(&self, stamp: &Path, version: &str) -> io::Result<()> {
        let path = self
            .path
            .to_str()
            .filter(|path| !path.contains(['\n', '\r']))
            .ok_or_else(|| io::Error::other("node path cannot be stored in the version stamp"))?;
        let mut name = stamp.as_os_str().to_owned();
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        name.push(format!(".tmp-{}-{nonce}", process::id()));
        let temp = PathBuf::from(name);
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp)?;
        let written = writeln!(file, "{path}\n{}\n{version}", self.mtime);
        drop(file);
        let result = written.and_then(|()| fs::rename(&temp, stamp));
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}
