use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use crate::clock;
use crate::fsx;
use crate::results::lock::{LockError, with_engine_mutation};

#[derive(Debug, Clone)]
pub struct Heartbeat {
    pub mtime_ms: i64,
    pub pid: Option<u32>,
}

pub fn heartbeat_path(dir: &Path) -> PathBuf {
    dir.join("heartbeat")
}

pub fn stop_path(dir: &Path) -> PathBuf {
    dir.join("stop")
}

pub fn read_heartbeat(dir: &Path) -> Option<Heartbeat> {
    let p = heartbeat_path(dir);
    let text = fs::read_to_string(&p).ok()?;
    let mtime_ms = fsx::mtime_ms(&p)?;
    let pid = text
        .trim()
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse::<u32>().ok());
    Some(Heartbeat { mtime_ms, pid })
}

/// Write a fixed-width heartbeat line in place (`r+`) when length matches so concurrent
/// Windows readers never observe an empty file or trigger rename EPERM (`src/results.mjs:219-254`).
pub fn write_heartbeat(dir: &Path, pid: u32) -> Result<(), LockError> {
    with_engine_mutation(dir, true, || {
        let p = heartbeat_path(dir);
        let line = format!("{} {pid}\n", clock::ms_to_iso(clock::now_ms()));
        let bytes = line.as_bytes();
        if let Ok(meta) = fs::metadata(&p)
            && meta.len() == bytes.len() as u64
            && let Ok(mut f) = OpenOptions::new().read(true).write(true).open(&p)
        {
            f.seek(SeekFrom::Start(0))
                .map_err(|e| LockError::Io(e.to_string()))?;
            f.write_all(bytes)
                .map_err(|e| LockError::Io(e.to_string()))?;
            f.flush().map_err(|e| LockError::Io(e.to_string()))?;
            return Ok(());
        }
        fs::write(&p, bytes).map_err(|e| LockError::Io(e.to_string()))
    })
}

/// Append one JSON event line to `run.log` and flush immediately (`src/runlog.mjs:65-73`).
pub fn append_run_log(dir: &Path, event: &Value) -> Result<(), LockError> {
    with_engine_mutation(dir, true, || {
        let p = dir.join("run.log");
        let mut line = crate::json::to_string_js(event);
        line.push('\n');
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&p)
            .map_err(|e| LockError::Io(e.to_string()))?;
        f.write_all(line.as_bytes())
            .map_err(|e| LockError::Io(e.to_string()))?;
        f.flush().map_err(|e| LockError::Io(e.to_string()))
    })
}

pub fn stop_requested(dir: &Path) -> Option<String> {
    let p = stop_path(dir);
    let text = fs::read_to_string(&p).ok()?;
    Some(text.trim().to_string())
}

pub fn write_stop(dir: &Path, reason: &str) -> Result<(), LockError> {
    let p = stop_path(dir);
    let body = format!("{}\n", reason.trim());
    fs::write(&p, body).map_err(|e| LockError::Io(e.to_string()))
}

pub fn clear_stop(dir: &Path) -> std::io::Result<()> {
    match fs::remove_file(stop_path(dir)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}
