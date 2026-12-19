use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

use crate::clock;
use crate::leaf_records::LeafRecord;
use crate::process;
use crate::process_listing::{LISTING_TIMEOUT_MS, ProcInfo, list_processes};
use crate::results::log::append_run_log;

const KILL_TIMEOUT_MS: u64 = 5_000;
const TASKKILL_NOT_FOUND: i32 = 128;
const ROOT_BIRTH_SLACK_MS: i64 = 1_000;
pub const REAP_BUDGET_MS: u64 = (2 * LISTING_TIMEOUT_MS + KILL_TIMEOUT_MS) * 2;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KilledProc {
    pub id: String,
    pub pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReapFailure {
    pub reason: String,
    pub ids: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReapResult {
    pub killed: Vec<KilledProc>,
    pub failure: Option<ReapFailure>,
}

pub struct ReapOptions {
    pub now_ms: i64,
    pub engine_alive: bool,
    pub last_beat_ms: Option<i64>,
    pub heartbeat_ms: i64,
    pub protect: Vec<u32>,
}

impl Default for ReapOptions {
    fn default() -> Self {
        Self {
            now_ms: clock::now_ms(),
            engine_alive: true,
            last_beat_ms: None,
            heartbeat_ms: 15_000,
            protect: vec![std::process::id()],
        }
    }
}

fn window_end(rec: &LeafRecord, opts: &ReapOptions) -> i64 {
    if let Some(s) = rec.settled_ms {
        return s;
    }
    if let Some(e) = rec.end_ms {
        return e;
    }
    if opts.engine_alive {
        return opts.now_ms;
    }
    match opts.last_beat_ms {
        Some(lb) => lb.saturating_add(opts.heartbeat_ms.saturating_mul(2)),
        None => opts.now_ms,
    }
}

/// Lineage-proof process selection (`src/reap.mjs:34-64`).
pub fn kept_for(
    rec: &LeafRecord,
    procs: &HashMap<u32, ProcInfo>,
    end_ms: i64,
) -> HashMap<u32, usize> {
    let mut via: HashMap<u32, &'static str> = HashMap::new();
    if let Some(&root) = procs.get(&rec.pid)
        && root.created_ms >= rec.started_ms
        && root.created_ms <= rec.started_ms.saturating_add(ROOT_BIRTH_SLACK_MS)
    {
        via.insert(root.pid, "root");
    }
    let recorded: HashMap<u32, i64> = rec.tree.iter().map(|t| (t.pid, t.created_ms)).collect();
    let live_parent = |p: ProcInfo| -> Option<ProcInfo> {
        let parent = *procs.get(&p.ppid)?;
        (parent.created_ms <= p.created_ms).then_some(parent)
    };
    loop {
        let mut grew = false;
        for &p in procs.values() {
            if via.contains_key(&p.pid) || p.pid == rec.pid {
                continue;
            }
            let parent_via = live_parent(p).and_then(|par| via.get(&par.pid).copied());
            let how = if recorded.get(&p.pid) == Some(&p.created_ms) || parent_via == Some("lineage") {
                Some("lineage")
            } else if parent_via.is_some() && p.created_ms >= rec.started_ms && p.created_ms <= end_ms {
                Some("chain")
            } else {
                None
            };
            if let Some(h) = how {
                via.insert(p.pid, h);
                grew = true;
            }
        }
        if !grew {
            break;
        }
    }
    let mut depth: HashMap<u32, usize> = HashMap::new();
    for &pid in via.keys() {
        let mut d = 0usize;
        let mut cur = pid;
        let mut seen = HashSet::new();
        while seen.insert(cur) {
            if via.get(&cur) == Some(&"root") {
                break;
            }
            d += 1;
            let Some(p) = procs.get(&cur) else { break };
            let Some(par) = live_parent(*p) else { break };
            if !via.contains_key(&par.pid) {
                break;
            }
            cur = par.pid;
        }
        depth.insert(pid, d);
    }
    depth
}

/// Kill a single leaf process tree cleanly per OS (`taskkill /PID <pid> /T /F` on Windows,
/// process group `SIGKILL` on POSIX).
pub fn kill_leaf_process_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        let pid_s = pid.to_string();
        let _ = process::run(
            "taskkill",
            &["/PID", &pid_s, "/T", "/F"],
            None,
            Some(Duration::from_millis(KILL_TIMEOUT_MS)),
        );
    }
    #[cfg(unix)]
    {
        unsafe {
            let _ = libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
            let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

/// Port of `reapLeaves` (`src/reap.mjs:163-194`).
pub fn reap_leaves(records: &[LeafRecord], opts: &ReapOptions) -> ReapResult {
    let active: Vec<&LeafRecord> = records.iter().filter(|r| !r.reaped).collect();
    if active.is_empty() {
        return ReapResult::default();
    }
    #[cfg(windows)]
    {
        let procs = match list_processes() {
            Ok(p) => p,
            Err(reason) => {
                return ReapResult {
                    killed: Vec::new(),
                    failure: Some(ReapFailure {
                        reason,
                        ids: active.iter().map(|r| r.id.clone()).collect(),
                    }),
                };
            }
        };
        let mut doomed: HashMap<u32, (String, usize)> = HashMap::new();
        for rec in &active {
            let end = window_end(rec, opts);
            for (pid, depth) in kept_for(rec, &procs, end) {
                if opts.protect.contains(&pid) {
                    continue;
                }
                let replace = doomed.get(&pid).is_none_or(|(_, d)| *d < depth);
                if replace {
                    doomed.insert(pid, (rec.id.clone(), depth));
                }
            }
        }
        let mut ordered: Vec<(u32, String, usize)> = doomed
            .into_iter()
            .map(|(pid, (id, d))| (pid, id, d))
            .collect();
        ordered.sort_by(|a, b| b.2.cmp(&a.2));

        let mut killed = Vec::new();
        let mut survivors: HashMap<String, String> = HashMap::new();
        for (pid, id, _) in ordered {
            let pid_s = pid.to_string();
            let r = process::run(
                "taskkill",
                &["/PID", &pid_s, "/F"],
                None,
                Some(Duration::from_millis(KILL_TIMEOUT_MS)),
            );
            if r.status == Some(0) || r.status == Some(TASKKILL_NOT_FOUND) {
                killed.push(KilledProc { id, pid });
            } else {
                survivors.entry(id).or_insert_with(|| {
                    format!(
                        "taskkill pid {pid}: {}",
                        r.error.unwrap_or_else(|| format!("exit {:?}", r.status))
                    )
                });
            }
        }
        let failure = (!survivors.is_empty()).then(|| ReapFailure {
            reason: survivors.values().cloned().collect::<Vec<_>>().join("; "),
            ids: survivors.into_keys().collect(),
        });
        ReapResult { killed, failure }
    }
    #[cfg(unix)]
    {
        let _ = (LISTING_TIMEOUT_MS, TASKKILL_NOT_FOUND);
        let procs = match list_processes() {
            Ok(p) => p,
            Err(reason) => {
                return ReapResult {
                    killed: Vec::new(),
                    failure: Some(ReapFailure {
                        reason,
                        ids: active.iter().map(|r| r.id.clone()).collect(),
                    }),
                };
            }
        };
        let mut doomed: HashMap<u32, (String, usize)> = HashMap::new();
        for rec in &active {
            let end = window_end(rec, opts);
            for (pid, depth) in kept_for(rec, &procs, end) {
                if opts.protect.contains(&pid) {
                    continue;
                }
                let replace = doomed.get(&pid).is_none_or(|(_, d)| *d < depth);
                if replace {
                    doomed.insert(pid, (rec.id.clone(), depth));
                }
            }
        }
        let mut ordered: Vec<(u32, String, usize)> = doomed
            .into_iter()
            .map(|(pid, (id, d))| (pid, id, d))
            .collect();
        ordered.sort_by(|a, b| b.2.cmp(&a.2));

        let mut killed = Vec::new();
        let mut survivors: HashMap<String, String> = HashMap::new();
        for (pid, id, _) in ordered {
            let rc = unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
            if rc == 0 {
                killed.push(KilledProc { id, pid });
            } else {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::ESRCH) {
                    killed.push(KilledProc { id, pid });
                } else {
                    survivors
                        .entry(id)
                        .or_insert_with(|| format!("kill pid {pid}: {err}"));
                }
            }
        }
        let failure = (!survivors.is_empty()).then(|| ReapFailure {
            reason: survivors.values().cloned().collect::<Vec<_>>().join("; "),
            ids: survivors.into_keys().collect(),
        });
        ReapResult { killed, failure }
    }
}

pub fn fallback_warning(ids: &[String], reason: Option<&str>) -> String {
    let suffix = reason
        .filter(|s| !s.is_empty())
        .map(|r| format!(" ({r})"))
        .unwrap_or_default();
    format!(
        "⚠ reap fell back to killing the leaf process only{suffix}; descendants may remain for: {}",
        ids.join(", ")
    )
}

pub fn reap_and_log(results_dir: &Path, records: &[LeafRecord], opts: &ReapOptions) -> ReapResult {
    let result = reap_leaves(records, opts);
    if let Some(ref fail) = result.failure {
        let _ = append_run_log(
            results_dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "reap-failed",
                "reason": fail.reason,
                "ids": fail.ids,
            }),
        );
    }
    result
}
