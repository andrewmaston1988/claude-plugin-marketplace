use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;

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

pub fn file_id_of_path(path: &Path) -> Option<FileId> {
    File::open(path)
        .ok()
        .and_then(|f| file_id_from_file(&f))
        .or_else(|| File::open(path).ok().and_then(|f| file_id_from_file(&f)))
}

/// Canonical owner line: `<iso> <pid> <host>` (`src/lock-file.mjs:13-15`).
pub fn format_lock_line(pid: u32, host: &str, now_ms: i64) -> String {
    format!("{} {} {}", clock::ms_to_iso(now_ms), pid, host)
        .trim()
        .to_string()
}

/// Port of `readLockFile` (`src/lock-file.mjs:27-37`).
pub fn read_lock_file(path: &Path) -> Option<LockRecord> {
    let raw = fs::read_to_string(path).ok()?;
    let line = raw.trim().to_string();
    let mtime_ms = fsx::mtime_ms(path).unwrap_or_else(clock::now_ms);
    let file_id = file_id_of_path(path);
    let mut parts = line.split(' ');
    let iso = parts.next().unwrap_or("").to_string();
    let pid = parts
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 0);
    let host_rest: Vec<&str> = parts.collect();
    let host_str = host_rest.join(" ").trim().to_string();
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
    let pid = std::process::id();
    let nonce = clock::now_ms();
    let tmp = path.with_file_name(format!(
        "{}.{pid}.{nonce}.tmp",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("lock")
    ));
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
            Err(_) => {
                // Fallback for volumes refusing hard links: exclusive create.
                match OpenOptions::new().write(true).create_new(true).open(path) {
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
                }
            }
        }
    })();
    let _ = fs::remove_file(&tmp);
    res
}

fn bound_claims() -> &'static Mutex<HashMap<String, EngineClaim>> {
    static MAP: OnceLock<Mutex<HashMap<String, EngineClaim>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn held_mutexes() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn assert_claim_held(dir: &Path) -> Result<(), LockError> {
    let key = compare_key(dir);
    let claim = {
        let map = bound_claims().lock().unwrap();
        map.get(&key).cloned()
    };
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

/// Port of `withEngineMutation` (`src/engine-claim-guard.mjs:189-212`).
pub fn with_engine_mutation<T>(
    dir: &Path,
    verify: bool,
    f: impl FnOnce() -> Result<T, LockError>,
) -> Result<T, LockError> {
    let key = compare_key(dir);
    let already_held = {
        let set = held_mutexes().lock().unwrap();
        set.contains(&key)
    };
    if already_held {
        if verify {
            assert_claim_held(dir)?;
        }
        return f();
    }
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
                    let foreign = cur.host.as_deref().is_some_and(|h| h != host);
                    let dead = (!foreign && cur.pid.is_none_or(|p| !process::is_alive(p)))
                        || (now - cur.mtime_ms >= 30_000)
                        || incomplete_publication(&cur, now, LOCK_SCRATCH_STALE_MS);
                    if dead {
                        let stale = dir.join(format!("{MUTATION_LOCK_FILE}.stale-{pid}"));
                        if fs::rename(&mutex_path, &stale).is_ok() {
                            if read_lock_file(&stale)
                                .as_ref()
                                .is_some_and(|moved| same_lock_file(&cur, moved))
                            {
                                let _ = fs::remove_file(&stale);
                            } else {
                                let _ = fs::hard_link(&stale, &mutex_path);
                                let _ = fs::remove_file(&stale);
                            }
                            continue;
                        }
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

    {
        let mut set = held_mutexes().lock().unwrap();
        set.insert(key.clone());
    }
    let out = (|| {
        if verify {
            assert_claim_held(dir)?;
        }
        f()
    })();
    {
        let mut set = held_mutexes().lock().unwrap();
        set.remove(&key);
    }
    if read_lock_file(&mutex_path)
        .as_ref()
        .is_some_and(|cur| same_lock_identity(cur, mutex_fid, &mutex_line))
    {
        let _ = fs::remove_file(&mutex_path);
    }
    out
}

/// Refuse `run`/`ask` while `<SWARM_HOME>/.migrate.lock` is held by a live process (`src/cmd-run.mjs:69-72`).
pub fn check_migrate_lock(state_dir: &Path) -> Result<(), LockError> {
    let path = state_dir.join(MIGRATE_LOCK_FILE);
    let Some(owner) = read_lock_file(&path) else {
        return Ok(());
    };
    let host = current_host_id();
    let foreign = owner.host.as_deref().is_some_and(|h| h != host);
    let live = if foreign {
        clock::now_ms() - owner.mtime_ms < 60_000
    } else {
        owner.pid.is_some_and(process::is_alive)
    };
    if live {
        return Err(LockError::MigrateActive(format!(
            "swarm migration in progress (pid {}{}) — retry once it finishes",
            owner.pid.map(|p| p.to_string()).unwrap_or_else(|| "unknown".to_string()),
            owner
                .host
                .as_deref()
                .map(|h| format!(" on {h}"))
                .unwrap_or_default()
        )));
    }
    Ok(())
}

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
            let stale_path = dir.join(format!("{ENGINE_LOCK_FILE}.stale-{pid}"));
            if fs::rename(&lock_path, &stale_path).is_ok() {
                if read_lock_file(&stale_path)
                    .as_ref()
                    .is_some_and(|moved| same_lock_file(&owner, moved))
                {
                    let _ = fs::remove_file(&stale_path);
                } else {
                    let _ = fs::hard_link(&stale_path, &lock_path);
                    let _ = fs::remove_file(&stale_path);
                }
            }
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
