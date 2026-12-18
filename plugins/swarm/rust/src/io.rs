use std::collections::HashMap;
use std::time::Duration;

use crate::clock;
use crate::http::{HttpClient, HttpResponse};

/// Engine I/O seam mirroring `makeDefaultIo` (`src/scheduler/run-task.mjs:31-56`).
/// Unit tests swap clock/env/fetch/memory/stdout without spawning real providers.
pub struct Io {
    pub env: HashMap<String, String>,
    pub http: HttpClient,
    pub now_override: Option<i64>,
    pub free_mem_mb_override: Option<u64>,
    pub exit_drain_ms: u64,
    pub max_lines: Option<usize>,
}

impl Default for Io {
    fn default() -> Self {
        Self::live()
    }
}

impl Io {
    pub fn live() -> Self {
        Self {
            env: std::env::vars().collect(),
            http: HttpClient::new(),
            now_override: None,
            free_mem_mb_override: None,
            exit_drain_ms: 2_000,
            max_lines: None,
        }
    }

    pub fn now_ms(&self) -> i64 {
        self.now_override.unwrap_or_else(clock::now_ms)
    }

    pub fn env_get(&self, key: &str) -> Option<&str> {
        self.env.get(key).map(String::as_str)
    }

    pub fn fetch_blocking(
        &self,
        url: &str,
        headers: &[(String, String)],
        timeout: Duration,
    ) -> Result<HttpResponse, String> {
        self.http.get_blocking(url, headers, timeout)
    }

    /// Available OS memory in MiB (operator decision 2026-12-18: prefer available
    /// memory over strictly-free pages so macOS/Linux don't false-park).
    pub fn available_mem_mb(&self) -> u64 {
        if let Some(v) = self.free_mem_mb_override {
            return v;
        }
        os_available_mem_mb().unwrap_or(u64::MAX)
    }
}

#[cfg(target_os = "linux")]
fn os_available_mem_mb() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/meminfo").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            let kb: u64 = rest.split_whitespace().next()?.parse().ok()?;
            return Some(kb / 1024);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn os_available_mem_mb() -> Option<u64> {
    // Fallback until 4B adds GlobalMemoryStatusEx; returning None disables false parking.
    None
}

#[cfg(target_os = "macos")]
fn os_available_mem_mb() -> Option<u64> {
    None
}
