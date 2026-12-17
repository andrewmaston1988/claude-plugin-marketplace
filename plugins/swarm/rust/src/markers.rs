use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Map, Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::fsx;
use crate::sha256;

pub const NUDGE_CAP: i64 = 2;
const NUDGE_MAX_AGE_MS: i64 = 86_400_000;
pub const SPENT_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
const SESSION_LOCK_WAIT_MS: u64 = 250;
const SESSION_LOCK_RETRY_MS: u64 = 10;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn ms_to_iso(ms: i64) -> String {
    DateTime::<Utc>::from_timestamp_millis(ms)
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn parse_iso_ms(iso: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(iso.trim())
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn write_run_marker(dir: &Path, name: &str, session_id: &str) {
    let _ = fs::write(dir.join(name), session_id);
}

pub fn has_run_marker(dir: &Path, name: &str, session_id: &str) -> bool {
    fs::read_to_string(dir.join(name))
        .ok()
        .is_some_and(|s| s == session_id)
}

/// Deterministic `s<first 32 sha256 hex>` matching `src/session-dir.mjs:32-35`.
pub fn session_dir_name(id: &str) -> String {
    let hex = sha256::hex(id.as_bytes());
    format!("s{}", &hex[..32])
}

pub fn session_dir(home: &Path, id: &str) -> PathBuf {
    home.join(".sessions").join(session_dir_name(id))
}

pub fn session_lock_path(home: &Path, id: &str) -> PathBuf {
    session_lock_path_encoded(home, &session_dir_name(id))
}

fn session_lock_path_encoded(home: &Path, encoded: &str) -> PathBuf {
    home.join(".sessions")
        .join(".locks")
        .join(format!("{encoded}.lock"))
}

const SESSION_DIR_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const PORT_TOUCHED_TTL_MS: i64 = 14 * 24 * 60 * 60 * 1000;
const LEAF_SWEEP_INTERVAL_MS: i64 = 60 * 60 * 1000;
const ABANDONED_LOCK_TTL_MS: i64 = 60 * 1000;

fn is_encoded_session_name(name: &str) -> bool {
    name.len() == 33
        && name.starts_with('s')
        && name.as_bytes()[1..]
            .iter()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn with_lock_encoded<F>(home: &Path, encoded: &str, wait: Option<Duration>, f: F) -> bool
where
    F: FnOnce() -> std::io::Result<()>,
{
    let lock_path = session_lock_path_encoded(home, encoded);
    if let Some(parent) = lock_path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let line = format!("{} {} rust\n", now_ms(), process::id());
    let deadline = wait.map(|d| std::time::Instant::now() + d);
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&lock_path) {
            Ok(mut file) => {
                let _ = file.write_all(line.as_bytes());
                drop(file);
                let ok = f().is_ok();
                if fs::read_to_string(&lock_path).ok().as_deref() == Some(line.as_str()) {
                    let _ = fs::remove_file(&lock_path);
                }
                return ok;
            }
            Err(_) => {
                let Some(dl) = deadline else {
                    return false;
                };
                let now = std::time::Instant::now();
                if now >= dl {
                    return false;
                }
                let step = Duration::from_millis(SESSION_LOCK_RETRY_MS)
                    .min(dl.saturating_duration_since(now));
                thread::sleep(step);
            }
        }
    }
}

fn try_lock_encoded<F>(home: &Path, encoded: &str, f: F)
where
    F: FnOnce(),
{
    let _ = with_lock_encoded(home, encoded, None, || {
        f();
        Ok(())
    });
}

fn collect_regular_files(dir: &Path, out: &mut Vec<(PathBuf, String, i64)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(st) = fs::symlink_metadata(&p) else {
            continue;
        };
        if st.file_type().is_symlink() {
            continue;
        }
        if st.is_dir() {
            collect_regular_files(&p, out);
        } else if st.is_file() {
            let mtime = fsx::mtime_ms(&p).unwrap_or(0);
            let name = entry.file_name().to_string_lossy().into_owned();
            out.push((p, name, mtime));
        }
    }
}

fn sweep_session_dir(dir: &Path, dir_mtime: i64, now: i64) {
    let mut files = Vec::new();
    collect_regular_files(dir, &mut files);
    let newest = files.iter().map(|f| f.2).fold(dir_mtime, i64::max);
    let ttl_for = |name: &str| {
        if name == "port-touched" {
            PORT_TOUCHED_TTL_MS
        } else {
            SESSION_DIR_TTL_MS
        }
    };
    let all_past = files.iter().all(|f| now - f.2 >= ttl_for(&f.1));
    if newest <= now - SESSION_DIR_TTL_MS && all_past {
        let _ = fs::remove_dir_all(dir);
        return;
    }
    for (p, name, mtime) in files {
        if now - mtime >= ttl_for(&name) {
            let _ = fs::remove_file(p);
        }
    }
}

pub fn sweep_on_start(home: &Path, correlated: bool, now: i64) {
    let sessions_root = home.join(".sessions");
    if correlated {
        let stamp = sessions_root.join(".sweep");
        if fsx::mtime_ms(&stamp).is_some_and(|m| now - m < LEAF_SWEEP_INTERVAL_MS) {
            return;
        }
        let _ = fsx::write_text(&stamp, "");
    }
    if let Ok(locks) = fs::read_dir(sessions_root.join(".locks")) {
        for entry in locks.flatten() {
            let p = entry.path();
            if fsx::mtime_ms(&p).is_some_and(|m| now - m >= ABANDONED_LOCK_TTL_MS) {
                let _ = fs::remove_file(p);
            }
        }
    }
    if let Ok(root_entries) = fs::read_dir(home) {
        for entry in root_entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().starts_with(".port-touched-") {
                let p = entry.path();
                if fsx::mtime_ms(&p).is_some_and(|m| now - m >= PORT_TOUCHED_TTL_MS) {
                    let _ = fs::remove_file(p);
                }
            }
        }
    }
    let Ok(entries) = fs::read_dir(&sessions_root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_encoded_session_name(&name) {
            continue;
        }
        let dir = entry.path();
        let Ok(st) = fs::symlink_metadata(&dir) else {
            continue;
        };
        if !st.is_dir() || st.file_type().is_symlink() {
            continue;
        }
        try_lock_encoded(home, &name, || {
            if let Ok(locked) = fs::symlink_metadata(&dir) {
                if locked.is_dir() && !locked.file_type().is_symlink() {
                    let mtime = fsx::mtime_ms(&dir).unwrap_or(0);
                    sweep_session_dir(&dir, mtime, now);
                }
            }
        });
    }
}

/// Acquire the per-session lock under `.sessions/.locks/<encoded>.lock`, run `f`, and release.
/// Mirrors `withSessionWrite` in `src/session-dir.mjs:141-164`.
pub fn with_session_write<F>(home: &Path, id: &str, f: F) -> bool
where
    F: FnOnce() -> std::io::Result<()>,
{
    with_lock_encoded(
        home,
        &session_dir_name(id),
        Some(Duration::from_millis(SESSION_LOCK_WAIT_MS)),
        f,
    )
}

pub fn fired_count(seen: Option<&Value>, session_id: &str) -> i64 {
    let Some(entry) = seen.and_then(Value::as_object).and_then(|o| o.get(session_id)) else {
        return 0;
    };
    if entry.is_number() {
        return 1;
    }
    entry
        .as_object()
        .and_then(|o| o.get("n"))
        .and_then(Value::as_i64)
        .unwrap_or(0)
}

pub fn under_cap(seen: Option<&Value>, session_id: &str, cap: i64) -> bool {
    fired_count(seen, session_id) < cap
}

pub fn record_firing(file: &Path, session_id: &str) {
    let now = now_ms();
    let mut map = fsx::read_json(file)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_else(Map::new);
    let current = fired_count(Some(&Value::Object(map.clone())), session_id);
    map.insert(session_id.to_string(), json!({ "n": current + 1, "t": now }));
    map.retain(|_, v| {
        let t = v
            .as_i64()
            .or_else(|| v.as_object().and_then(|o| o.get("t")).and_then(Value::as_i64));
        t.is_some_and(|ts| now - ts <= NUDGE_MAX_AGE_MS)
    });
    if let Ok(text) = serde_json::to_string(&Value::Object(map)) {
        let _ = fsx::write_text(file, &text);
    }
}

// ---- spent-tokens (`src/spent-tokens.mjs`) ----

fn is_token(token: &str) -> bool {
    !token.is_empty()
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn spent_dir(home: &Path) -> PathBuf {
    home.join("validated").join("spent")
}

pub fn spent_path(home: &Path, token: &str) -> PathBuf {
    spent_dir(home).join(token)
}

pub fn is_spent(home: &Path, token: &str) -> bool {
    is_token(token) && spent_path(home, token).exists()
}

pub fn mark_spent(home: &Path, token: &str) -> bool {
    if !is_token(token) {
        return false;
    }
    fsx::write_text_atomic(&spent_path(home, token), "").is_ok()
}

pub fn sweep_spent(home: &Path, max_age_ms: i64) {
    let Ok(entries) = fs::read_dir(spent_dir(home)) else {
        return;
    };
    let cutoff = now_ms() - max_age_ms;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Ok(meta) = fs::metadata(&path) {
            if meta.is_file() {
                if let Some(mtime_ms) = fsx::mtime_ms(&path) {
                    if mtime_ms < cutoff {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_dir_name_is_s_plus_32_hex() {
        let name = session_dir_name("abc-123");
        assert_eq!(name.len(), 33);
        assert!(name.starts_with('s'));
        assert!(name[1..].bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(session_dir_name("ABC"), session_dir_name("abc"));
    }
}
