use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub fn mkdirs(dir: &Path) -> io::Result<()> {
    fs::create_dir_all(dir)
}

pub fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn mtime_ms(path: &Path) -> Option<i64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

pub fn write_text(path: &Path, text: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, text)
}

pub fn write_bytes_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = unique_temp(path);
    fs::write(&tmp, bytes)?;
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

pub fn write_text_atomic(path: &Path, text: &str) -> io::Result<()> {
    write_bytes_atomic(path, text.as_bytes())
}

pub fn write_json_atomic(path: &Path, value: &Value) -> io::Result<()> {
    let text = serde_json::to_string(value).map_err(io::Error::other)?;
    write_text_atomic(path, &text)
}

pub fn append_line(path: &Path, line: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new().create(true).append(true).open(path)?;
    writeln!(file, "{line}")
}

pub fn unique_temp(path: &Path) -> PathBuf {
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut name = path.as_os_str().to_os_string();
    name.push(format!(".{}.{seq}.tmp", process::id()));
    PathBuf::from(name)
}

#[cfg(unix)]
fn set_executable(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn set_executable(_path: &Path) -> io::Result<()> {
    Ok(())
}

/// Replace an executable at `dest` with `src` without triggering ETXTBSY on
/// Unix or a sharing violation on Windows when `dest` is currently running.
pub fn copy_binary_atomic(src: &Path, dest: &Path) -> io::Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut old_name = dest.as_os_str().to_os_string();
    old_name.push(".old");
    let old_path = PathBuf::from(old_name);
    let _ = fs::remove_file(&old_path);

    let tmp = unique_temp(dest);
    if let Err(err) = fs::copy(src, &tmp).and_then(|_| set_executable(&tmp)) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if fs::rename(&tmp, dest).is_ok() {
        return Ok(());
    }
    #[cfg(windows)]
    {
        if dest.exists() {
            let _ = fs::remove_file(&old_path);
            if fs::rename(dest, &old_path).is_ok() {
                if fs::rename(&tmp, dest).is_ok() {
                    return Ok(());
                }
                let _ = fs::rename(&old_path, dest);
            }
        }
    }
    let err = fs::rename(&tmp, dest).unwrap_err();
    let _ = fs::remove_file(&tmp);
    Err(err)
}

/// Exclusive lock-file guard using `O_CREAT | O_EXCL` (`create_new(true)`),
/// automatically unlinking the lock file on drop.
pub struct FileLockGuard {
    path: PathBuf,
}

impl Drop for FileLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Acquire an exclusive advisory lock file at `lock_path`, retrying up to `wait_ms`
/// and clearing stale locks older than 60s.
pub fn acquire_file_lock(lock_path: &Path, wait_ms: u64) -> io::Result<FileLockGuard> {
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(wait_ms);
    loop {
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(lock_path)
        {
            Ok(mut f) => {
                use std::io::Write;
                let _ = writeln!(f, "{}", std::process::id());
                return Ok(FileLockGuard {
                    path: lock_path.to_path_buf(),
                });
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let owner_alive = fs::read_to_string(lock_path)
                    .ok()
                    .and_then(|s| s.trim().parse::<u32>().ok())
                    .is_some_and(crate::process::is_alive);
                if !owner_alive
                    && let Ok(meta) = fs::metadata(lock_path)
                    && let Ok(modified) = meta.modified()
                    && modified.elapsed().is_ok_and(|d| d.as_secs() >= 60)
                {
                    let _ = fs::remove_file(lock_path);
                    continue;
                }
                if std::time::Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::WouldBlock,
                        format!("lock busy: {}", lock_path.display()),
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => return Err(e),
        }
    }
}
