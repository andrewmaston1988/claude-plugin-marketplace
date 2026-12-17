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

/// Deterministic `s<first 32 sha256 hex>` matching `src/session-dir.mjs:32-35`.
pub fn session_dir_name(id: &str) -> String {
    let hex = sha256::hex(id.as_bytes());
    format!("s{}", &hex[..32])
}

pub fn session_dir(home: &Path, id: &str) -> PathBuf {
    home.join(".sessions").join(session_dir_name(id))
}

pub fn session_lock_path(home: &Path, id: &str) -> PathBuf {
    home.join(".sessions")
        .join(".locks")
        .join(format!("{}.lock", session_dir_name(id)))
}

/// Acquire the per-session lock under `.sessions/.locks/<encoded>.lock`, run `f`, and release.
/// Mirrors `withSessionWrite` in `src/session-dir.mjs:141-164`.
pub fn with_session_write<F>(home: &Path, id: &str, f: F) -> bool
where
    F: FnOnce() -> std::io::Result<()>,
{
    let lock_path = session_lock_path(home, id);
    if let Some(parent) = lock_path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    let line = format!("{} {} rust\n", now_ms(), process::id());
    let deadline = std::time::Instant::now() + Duration::from_millis(SESSION_LOCK_WAIT_MS);
    loop {
        match OpenOptions::new().write(true).create_new(true).open(&lock_path) {
            Ok(mut file) => {
                let _ = file.write_all(line.as_bytes());
                drop(file);
                let ok = f().is_ok();
                // Ownership-checked release: only remove if our line is still there.
                if fs::read_to_string(&lock_path).ok().as_deref() == Some(line.as_str()) {
                    let _ = fs::remove_file(&lock_path);
                }
                return ok;
            }
            Err(_) => {
                let now = std::time::Instant::now();
                if now >= deadline {
                    return false;
                }
                let step = Duration::from_millis(SESSION_LOCK_RETRY_MS)
                    .min(deadline.saturating_duration_since(now));
                thread::sleep(step);
            }
        }
    }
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
                if let Ok(modified) = meta.modified() {
                    let mtime_ms = modified
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0);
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
