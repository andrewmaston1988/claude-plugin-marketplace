use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::clock;
use crate::http::{HttpClient, HttpResponse};

/// Default exit drain grace window (ms) after a leaf process exits while descendants hold pipes.
pub const EXIT_DRAIN_MS: u64 = 2_000;

/// Engine I/O seam mirroring `makeDefaultIo` (`src/scheduler/run-task.mjs:31-56`).
/// Unit tests swap clock/env/fetch/memory/stdout without spawning real providers.
pub struct Io {
    pub env: HashMap<String, String>,
    pub http: HttpClient,
    pub now_override: Option<i64>,
    pub free_mem_mb_override: Option<Arc<AtomicU64>>,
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
            exit_drain_ms: EXIT_DRAIN_MS,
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

    /// Available OS memory in MiB (prefers reclaimable available pages over
    /// strictly-free pages; returns `u64::MAX` when the OS probe is unavailable
    /// so the memory valve fails open rather than false-parking).
    pub fn available_mem_mb(&self) -> u64 {
        if let Some(v) = &self.free_mem_mb_override {
            return v.load(Ordering::Relaxed);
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
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        return None;
    }
    Some(status.ullAvailPhys / (1024 * 1024))
}

#[cfg(target_os = "macos")]
fn os_available_mem_mb() -> Option<u64> {
    let out = std::process::Command::new("vm_stat").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut page_size: u64 = 4096;
    let mut avail_pages: u64 = 0;
    for line in text.lines() {
        if let Some(rest) = line.split("page size of ").nth(1) {
            if let Some(num) = rest.split_whitespace().next() {
                if let Ok(ps) = num.parse::<u64>() {
                    page_size = ps;
                }
            }
        }
        for key in ["Pages free:", "Pages inactive:", "Pages speculative:"] {
            if let Some(rest) = line.strip_prefix(key) {
                let n: u64 = rest.trim().trim_end_matches('.').parse().ok().unwrap_or(0);
                avail_pages = avail_pages.saturating_add(n);
            }
        }
    }
    (avail_pages > 0).then(|| avail_pages.saturating_mul(page_size) / (1024 * 1024))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn available_mem_mb_reads_real_os_memory() {
        let io = Io::live();
        let mb = io.available_mem_mb();
        assert!(mb > 0 && mb < u64::MAX, "expected real OS memory, got {mb}");
    }
}
