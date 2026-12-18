use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::{TimeZone, Utc};
use serde_json::{Map, Value};

use crate::markers::now_ms;

pub const LOG_MAX_BYTES: u64 = 1_000_000;

#[derive(Debug, Clone)]
pub struct DaemonLog {
    dir: PathBuf,
    path: PathBuf,
    max_bytes: u64,
}

impl DaemonLog {
    pub fn new(log_dir: &Path) -> Self {
        Self::with_options(log_dir, "dashboard.log", LOG_MAX_BYTES)
    }

    pub fn with_options(log_dir: &Path, file: &str, max_bytes: u64) -> Self {
        Self {
            dir: log_dir.to_path_buf(),
            path: log_dir.join(file),
            max_bytes,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn log(&self, event: &str, fields: Value) {
        self.log_at(event, fields, now_ms());
    }

    pub fn log_at(&self, event: &str, fields: Value, ts_ms: i64) {
        let _ = fs::create_dir_all(&self.dir);
        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len() > self.max_bytes {
                let mut rotated = self.path.as_os_str().to_os_string();
                rotated.push(".1");
                let _ = fs::rename(&self.path, PathBuf::from(rotated));
            }
        }
        let iso = Utc
            .timestamp_millis_opt(ts_ms)
            .single()
            .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
            .unwrap_or_else(|| Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let mut obj = Map::new();
        obj.insert("t".to_string(), Value::String(iso));
        obj.insert("event".to_string(), Value::String(event.to_string()));
        if let Value::Object(extra) = fields {
            for (k, v) in extra {
                obj.insert(k, v);
            }
        }
        if let Ok(line) = serde_json::to_string(&Value::Object(obj)) {
            if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&self.path) {
                let _ = writeln!(file, "{line}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_once_past_max_bytes() {
        let dir = std::env::temp_dir().join(format!("swarm-log-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let logger = DaemonLog::with_options(&dir, "dashboard.log", 40);
        logger.log_at("a", serde_json::json!({"msg": "first line of log"}), 1_700_000_000_000);
        logger.log_at("b", serde_json::json!({"msg": "second line triggers rotation"}), 1_700_000_001_000);
        assert!(dir.join("dashboard.log.1").exists());
        assert!(dir.join("dashboard.log").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
