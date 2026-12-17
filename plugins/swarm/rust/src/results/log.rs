use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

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
    let meta = fs::metadata(&p).ok()?;
    let mtime_ms = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    let pid = text
        .trim()
        .split(' ')
        .nth(1)
        .and_then(|s| s.parse::<u32>().ok());
    Some(Heartbeat { mtime_ms, pid })
}
