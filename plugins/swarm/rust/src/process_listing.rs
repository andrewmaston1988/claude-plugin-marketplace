use std::collections::HashMap;
use std::time::Duration;

use crate::clock;
use crate::process;

pub const LISTING_TIMEOUT_MS: u64 = 20_000;
const SHELLS: &[&str] = &["powershell", "pwsh"];
const LISTING_SCRIPT: &str = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcInfo {
    pub pid: u32,
    pub ppid: u32,
    pub created_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeafEnvMarker {
    pub leaf: String,
    pub corr: String,
}

/// Parse `<pid> <ppid> <createdMs>` lines (`src/process-listing.mjs:38-45`).
pub fn parse_listing(text: &str) -> HashMap<u32, ProcInfo> {
    let mut map = HashMap::new();
    for line in text.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() == 3
            && let (Ok(pid), Ok(ppid), Ok(created_ms)) = (
                parts[0].parse::<u32>(),
                parts[1].parse::<u32>(),
                parts[2].parse::<i64>(),
            )
        {
            map.insert(pid, ProcInfo { pid, ppid, created_ms });
        }
    }
    map
}

#[cfg(unix)]
fn parse_etime_secs(s: &str) -> Option<i64> {
    let (days, rest) = match s.split_once('-') {
        Some((d, r)) => (d.parse::<i64>().ok()?, r),
        None => (0, s),
    };
    let parts: Vec<i64> = rest
        .split(':')
        .map(|p| p.parse::<i64>().ok())
        .collect::<Option<Vec<_>>>()?;
    let secs = match parts.as_slice() {
        [m, s] => m * 60 + s,
        [h, m, s] => h * 3600 + m * 60 + s,
        _ => return None,
    };
    Some(days * 86_400 + secs)
}

/// Query running processes with `(pid, ppid, created_ms)` (`src/process-listing.mjs:20-50`).
pub fn list_processes() -> Result<HashMap<u32, ProcInfo>, String> {
    #[cfg(windows)]
    {
        let deadline = clock::now_ms() + LISTING_TIMEOUT_MS as i64;
        let mut last_err = "no PowerShell found".to_string();
        for shell in SHELLS {
            let rem = deadline - clock::now_ms();
            if rem <= 0 {
                break;
            }
            let r = process::run(
                shell,
                &["-NoProfile", "-NonInteractive", "-Command", LISTING_SCRIPT],
                None,
                Some(Duration::from_millis(rem as u64)),
            );
            if let Some(err) = r.error {
                last_err = format!("{shell}: {err}");
                continue;
            }
            if r.status != Some(0) {
                last_err = format!("{shell} exited {:?}", r.status);
                continue;
            }
            return Ok(parse_listing(&r.stdout));
        }
        Err(last_err)
    }
    #[cfg(unix)]
    {
        let _ = (SHELLS, LISTING_SCRIPT);
        let now_ms = clock::now_ms();
        let r = process::run(
            "ps",
            &["-eo", "pid=,ppid=,etime="],
            None,
            Some(Duration::from_millis(LISTING_TIMEOUT_MS)),
        );
        if let Some(err) = r.error {
            return Err(format!("ps: {err}"));
        }
        if r.status != Some(0) {
            return Err(format!("ps exited {:?}: {}", r.status, r.stderr.trim()));
        }
        let mut map = HashMap::new();
        for line in r.stdout.lines() {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() == 3
                && let (Ok(pid), Ok(ppid), Some(secs)) = (
                    parts[0].parse::<u32>(),
                    parts[1].parse::<u32>(),
                    parse_etime_secs(parts[2]),
                )
            {
                map.insert(
                    pid,
                    ProcInfo {
                        pid,
                        ppid,
                        created_ms: now_ms.saturating_sub(secs * 1_000),
                    },
                );
            }
        }
        Ok(map)
    }
}

/// Walk live descendants of `root_pid` where parent.created_ms <= child.created_ms (`src/process-listing.mjs:96-110`).
pub fn live_descendants(procs: &HashMap<u32, ProcInfo>, root_pid: u32) -> Vec<(u32, i64)> {
    let Some(&root) = procs.get(&root_pid) else {
        return Vec::new();
    };
    let mut found: HashMap<u32, ProcInfo> = HashMap::new();
    found.insert(root_pid, root);
    loop {
        let mut grew = false;
        for &p in procs.values() {
            if found.contains_key(&p.pid) {
                continue;
            }
            if let Some(&parent) = found.get(&p.ppid)
                && parent.created_ms <= p.created_ms
            {
                found.insert(p.pid, p);
                grew = true;
            }
        }
        if !grew {
            break;
        }
    }
    found.remove(&root_pid);
    found
        .into_values()
        .map(|p| (p.pid, p.created_ms))
        .collect()
}

/// Parse `<pid>\t<leaf>\t<corr>` or `<pid>\tERR` (`src/process-listing.mjs:166-173`).
pub fn parse_env_reads(text: &str) -> HashMap<u32, Option<LeafEnvMarker>> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let clean = line.trim_end_matches('\r');
        let parts: Vec<&str> = clean.split('\t').collect();
        if let Some(pid) = parts.first().and_then(|s| s.parse::<u32>().ok()) {
            if parts.len() == 2 && parts[1] == "ERR" {
                out.insert(pid, None);
            } else if parts.len() >= 3 {
                out.insert(
                    pid,
                    Some(LeafEnvMarker {
                        leaf: parts[1].to_string(),
                        corr: parts[2].to_string(),
                    }),
                );
            }
        }
    }
    out
}
