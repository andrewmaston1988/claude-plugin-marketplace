use std::cell::RefCell;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};

use crate::clock;
use crate::fsx;
use crate::host::current_host_id;
use crate::process;
use crate::roots::compare_key;

pub const ENGINE_LOCK_FILE: &str = "engine.lock";
pub const MUTATION_LOCK_FILE: &str = ".engine.mutation.lock";
pub const MIGRATE_LOCK_FILE: &str = ".migrate.lock";
pub const LOCK_SCRATCH_STALE_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileId {
    pub dev: u64,
    pub ino: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockRecord {
    pub iso: String,
    pub pid: Option<u32>,
    pub host: Option<String>,
    pub mtime_ms: i64,
    pub file_id: Option<FileId>,
    pub line: String,
}

#[derive(Debug, Clone)]
pub struct EngineClaim {
    pub dir: PathBuf,
    pub path: PathBuf,
    pub line: String,
    pub file_id: FileId,
    pub pid: u32,
    pub host: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockError {
    Held {
        pid: Option<u32>,
        host: Option<String>,
        message: String,
    },
    ClaimLost(String),
    MigrateActive(String),
    Io(String),
}

impl std::fmt::Display for LockError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Held { message, .. }
            | Self::ClaimLost(message)
            | Self::MigrateActive(message)
            | Self::Io(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for LockError {}

/// Single canonical foreign-host check shared across `results/lock.rs` and `stale_lock.rs`.
pub fn is_foreign_host(owner_host: Option<&str>, self_host: &str) -> bool {
    match owner_host {
        Some(h) => h != self_host,
        None => self_host.starts_with("wsl:"),
    }
}

#[cfg(unix)]
pub fn file_id_from_file(file: &File) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().ok()?;
    Some(FileId {
        dev: meta.dev(),
        ino: meta.ino(),
    })
}

#[cfg(windows)]
pub fn file_id_from_file(file: &File) -> Option<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if ok == 0 {
        return None;
    }
    let ino = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
    Some(FileId {
        dev: info.dwVolumeSerialNumber as u64,
        ino,
    })
}

/// Canonical owner line: `<iso> <pid> <host>` (`src/lock-file.mjs:13-15`).
pub fn format_lock_line(pid: u32, host: &str, now_ms: i64) -> String {
    format!("{} {} {}", clock::ms_to_iso(now_ms), pid, host)
        .trim()
        .to_string()
}

/// Read content, mtime, and file identity from ONE open handle (no torn read across opens).
pub fn read_lock_file(path: &Path) -> Option<LockRecord> {
    let mut f = File::open(path).ok().or_else(|| File::open(path).ok())?;
    let file_id = file_id_from_file(&f);
    let mtime_ms = f
        .metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or_else(clock::now_ms);
    let mut raw = String::new();
    f.read_to_string(&mut raw).ok()?;
    let line = raw.trim().to_string();
    let mut parts = line.split(' ');
    let iso = parts.next().unwrap_or("").to_string();
    let pid = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 0);
    let host_str = parts.collect::<Vec<_>>().join(" ").trim().to_string();
    let host = (!host_str.is_empty()).then_some(host_str);
    Some(LockRecord {
        iso,
        pid,
        host,
        mtime_ms,
        file_id,
        line,
    })
}

pub fn same_lock_file(a: &LockRecord, b: &LockRecord) -> bool {
    a.file_id.is_some()
        && a.file_id == b.file_id
        && a.line == b.line
        && a.mtime_ms == b.mtime_ms
}

pub fn same_lock_identity(a: &LockRecord, file_id: FileId, line: &str) -> bool {
    a.file_id == Some(file_id) && a.line == line
}

pub fn incomplete_publication(owner: &LockRecord, now_ms: i64, grace_ms: i64) -> bool {
    owner.line.is_empty() && now_ms - owner.mtime_ms >= grace_ms
}

fn publish_lock_file(path: &Path, line: &str) -> Result<Option<FileId>, String> {
    let body = if line.ends_with('\n') {
        line.to_string()
    } else {
        format!("{line}\n")
    };
    let tmp = fsx::unique_temp(path);
    let res = (|| -> Result<Option<FileId>, String> {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("create lock tmp: {e}"))?;
        let fid = file_id_from_file(&f)
            .ok_or_else(|| format!("cannot prove identity of lock at {}", tmp.display()))?;
        f.write_all(body.as_bytes())
            .map_err(|e| format!("write lock tmp: {e}"))?;
        drop(f);
        match fs::hard_link(&tmp, path) {
            Ok(()) => Ok(Some(fid)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
            Err(_) => match OpenOptions::new().write(true).create_new(true).open(path) {
                Ok(mut cf) => {
                    let cfid = file_id_from_file(&cf)
                        .ok_or_else(|| format!("cannot prove identity of {}", path.display()))?;
                    if let Err(we) = cf.write_all(body.as_bytes()) {
                        let _ = fs::remove_file(path);
                        return Err(format!("write lock: {we}"));
                    }
                    Ok(Some(cfid))
                }
                Err(ce) if ce.kind() == std::io::ErrorKind::AlreadyExists => Ok(None),
                Err(ce) => Err(format!("publish lock: {ce}")),
            },
        }
    })();
    let _ = fs::remove_file(&tmp);
    res
}

fn quarantine_stale_lock(lock_path: &Path, expected: &LockRecord, pid: u32) -> bool {
    let name = lock_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("lock");
    let stale = lock_path.with_file_name(format!("{name}.stale-{pid}"));
    if fs::rename(lock_path, &stale).is_err() {
        return false;
    }
    if read_lock_file(&stale)
        .as_ref()
        .is_some_and(|moved| same_lock_file(expected, moved))
    {
        let _ = fs::remove_file(&stale);
        true
    } else {
        if fs::hard_link(&stale, lock_path).is_ok() {
            let _ = fs::remove_file(&stale);
        }
        // On conflict (AlreadyExists or error), NEVER overwrite lock_path with rename —
        // another live owner may have published it; leave lock_path intact and preserve &stale.
        false
    }
}

fn bound_claims() -> &'static Mutex<HashMap<String, EngineClaim>> {
    static MAP: OnceLock<Mutex<HashMap<String, EngineClaim>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn per_dir_locks() -> &'static Mutex<HashMap<String, Arc<Mutex<()>>>> {
    static MAP: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

thread_local! {
    static THREAD_DEPTH: RefCell<HashMap<String, usize>> = RefCell::new(HashMap::new());
}

struct FileMutexGuard {
    path: PathBuf,
    fid: FileId,
    line: String,
    key: String,
}

impl Drop for FileMutexGuard {
    fn drop(&mut self) {
        THREAD_DEPTH.with(|d| {
            let mut map = d.borrow_mut();
            if let Some(cnt) = map.get_mut(&self.key) {
                if *cnt <= 1 {
                    map.remove(&self.key);
                } else {
                    *cnt -= 1;
                }
            }
        });
        if read_lock_file(&self.path)
            .as_ref()
            .is_some_and(|cur| same_lock_identity(cur, self.fid, &self.line))
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub fn assert_claim_held(dir: &Path) -> Result<(), LockError> {
    let key = compare_key(dir);
    let claim = bound_claims().lock().unwrap().get(&key).cloned();
    let Some(claim) = claim else {
        return Ok(());
    };
    match read_lock_file(&claim.path) {
        Some(cur) if same_lock_identity(&cur, claim.file_id, &claim.line) => Ok(()),
        _ => Err(LockError::ClaimLost(format!(
            "engine claim lost for {}",
            dir.display()
        ))),
    }
}

/// Thread-safe, re-entrant per-`resultsDir` mutation fence (`src/engine-claim-guard.mjs:189-212`).
pub fn with_engine_mutation<T>(
    dir: &Path,
    verify: bool,
    f: impl FnOnce() -> Result<T, LockError>,
) -> Result<T, LockError> {
    let key = compare_key(dir);
    let reentrant = THREAD_DEPTH.with(|d| d.borrow().get(&key).copied().unwrap_or(0) > 0);
    if reentrant {
        if verify {
            assert_claim_held(dir)?;
        }
        return f();
    }

    let dir_mutex = {
        let mut map = per_dir_locks().lock().unwrap();
        Arc::clone(map.entry(key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
    };
    let _in_proc_guard = dir_mutex.lock().unwrap_or_else(|e| e.into_inner());

    let _ = fs::create_dir_all(dir);
    let mutex_path = dir.join(MUTATION_LOCK_FILE);
    let pid = std::process::id();
    let host = current_host_id();
    let deadline = clock::now_ms() + 5_000;

    let (mutex_fid, mutex_line) = loop {
        let now = clock::now_ms();
        let line = format_lock_line(pid, &host, now);
        match publish_lock_file(&mutex_path, &line).map_err(LockError::Io)? {
            Some(fid) => break (fid, line),
            None => {
                if let Some(cur) = read_lock_file(&mutex_path) {
                    let foreign = is_foreign_host(cur.host.as_deref(), &host);
                    let dead = if foreign {
                        now - cur.mtime_ms >= 30_000
                            || incomplete_publication(&cur, now, LOCK_SCRATCH_STALE_MS)
                    } else {
                        cur.pid.is_some_and(|p| !process::is_alive(p))
                            || incomplete_publication(&cur, now, LOCK_SCRATCH_STALE_MS)
                    };
                    if dead && quarantine_stale_lock(&mutex_path, &cur, pid) {
                        continue;
                    }
                }
                if clock::now_ms() >= deadline {
                    return Err(LockError::Io(format!(
                        "timed out waiting for mutation mutex {}",
                        mutex_path.display()
                    )));
                }
                thread::sleep(Duration::from_millis(15));
            }
        }
    };

    THREAD_DEPTH.with(|d| {
        *d.borrow_mut().entry(key.clone()).or_insert(0) += 1;
    });
    let _file_guard = FileMutexGuard {
        path: mutex_path,
        fid: mutex_fid,
        line: mutex_line,
        key,
    };

    if verify {
        assert_claim_held(dir)?;
    }
    f()
}

/// Refuse `run`/`ask` while `<SWARM_HOME>/.migrate.lock` is held by a live process (`src/cmd-run.mjs:69-72`).
pub fn check_migrate_lock(state_dir: &Path) -> Result<(), LockError> {
    let path = state_dir.join(MIGRATE_LOCK_FILE);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(LockError::MigrateActive(format!(
                "unable to inspect migration lock {}: {e}",
                path.display()
            )));
        }
        Ok(_) => {}
    }
    let Some(owner) = read_lock_file(&path) else {
        return Err(LockError::MigrateActive(format!(
            "swarm migration lock {} exists but could not be read — retry once migration finishes",
            path.display()
        )));
    };
    let host = current_host_id();
    let foreign = is_foreign_host(owner.host.as_deref(), &host);
    let live = if foreign {
        clock::now_ms() - owner.mtime_ms < 60_000
    } else {
        owner.pid.is_some_and(process::is_alive)
    };
    if live {
        return Err(LockError::MigrateActive(format!(
            "swarm migration in progress (pid {}{}) — retry once it finishes",
            owner
                .pid
                .map(|p| p.to_string())
                .unwrap_or_else(|| "unknown".to_string()),
            owner
                .host
                .as_deref()
                .map(|h| format!(" on {h}"))
                .unwrap_or_default()
        )));
    }
    Ok(())
}

/// The verb a run claims with: the only one that clears the last run's stop.
pub const RUN_VERB: &str = "run";

/// Acquire `engine.lock` for `dir` with stale takeover proof (`src/engine-lock.mjs:308-365`).
pub fn claim_engine(dir: &Path, heartbeat_ms: i64, verb: &str) -> Result<EngineClaim, LockError> {
    fs::create_dir_all(dir).map_err(|e| LockError::Io(e.to_string()))?;
    with_engine_mutation(dir, false, || {
        let lock_path = dir.join(ENGINE_LOCK_FILE);
        let pid = std::process::id();
        let host = current_host_id();

        for _attempt in 0..3 {
            let now = clock::now_ms();
            let line = format_lock_line(pid, &host, now);
            if let Some(fid) = publish_lock_file(&lock_path, &line).map_err(LockError::Io)? {
                let claim = EngineClaim {
                    dir: dir.to_path_buf(),
                    path: lock_path,
                    line,
                    file_id: fid,
                    pid,
                    host,
                };
                bound_claims()
                    .lock()
                    .unwrap()
                    .insert(compare_key(dir), claim.clone());
                // An old stop was for the last run. Clearing it later could erase a new one.
                if verb == RUN_VERB
                    && let Err(e) = crate::results::log::clear_stop(dir)
                {
                    crate::ui::err(&format!("⚠ could not clear the last run's stop, so this run will stop too: {e}"));
                }
                return Ok(claim);
            }

            let Some(owner) = read_lock_file(&lock_path) else {
                continue;
            };
            let stale_owner = crate::stale_lock::LockOwner {
                pid: owner.pid,
                host: owner.host.clone(),
                mtime_ms: owner.mtime_ms,
            };
            let is_stale = incomplete_publication(&owner, now, LOCK_SCRATCH_STALE_MS)
                || crate::stale_lock::engine_claim_stale_at(
                    dir,
                    &stale_owner,
                    heartbeat_ms,
                    now,
                    &host,
                );
            if !is_stale {
                let who = owner
                    .pid
                    .map(|p| format!("pid {p}"))
                    .unwrap_or_else(|| "unknown pid".to_string());
                let where_host = owner
                    .host
                    .as_deref()
                    .map(|h| format!(" on {h}"))
                    .unwrap_or_default();
                return Err(LockError::Held {
                    pid: owner.pid,
                    host: owner.host,
                    message: format!(
                        "cannot {verb}: another swarm engine ({who}{where_host}) is already running in {}",
                        dir.display()
                    ),
                });
            }
            let _ = quarantine_stale_lock(&lock_path, &owner, pid);
        }
        Err(LockError::Io(format!(
            "failed to acquire engine lock in {}",
            dir.display()
        )))
    })
}

/// Release `engine.lock` only if it still belongs to `claim`.
pub fn release_engine(claim: &EngineClaim) {
    let _ = with_engine_mutation(&claim.dir, false, || {
        if read_lock_file(&claim.path)
            .as_ref()
            .is_some_and(|cur| same_lock_identity(cur, claim.file_id, &claim.line))
        {
            let _ = fs::remove_file(&claim.path);
        }
        bound_claims()
            .lock()
            .unwrap()
            .remove(&compare_key(&claim.dir));
        Ok(())
    });
}
