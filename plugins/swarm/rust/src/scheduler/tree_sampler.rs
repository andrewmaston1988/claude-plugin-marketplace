//! Windows only: on each heartbeat, record what hangs off every live leaf, so a later reap can
//! prove an orphan was the leaf's. POSIX leaves are their own process group, so nothing is lost.

use std::path::Path;
#[cfg(windows)]
use std::collections::{HashMap, HashSet};
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::{Arc, Mutex};

#[cfg(windows)]
use serde_json::json;

#[cfg(windows)]
use crate::clock;

#[derive(Default)]
pub struct TreeSampler {
    #[cfg(windows)]
    seen: Arc<Mutex<HashMap<String, HashSet<(u32, i64)>>>>,
    #[cfg(windows)]
    in_flight: Arc<AtomicBool>,
}

impl TreeSampler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start one background listing for the run's unsettled leaves. A beat while the last
    /// listing still runs is skipped rather than queued.
    pub fn sample(&self, results_dir: &Path, heartbeat_ms: i64) {
        #[cfg(windows)]
        {
            if self.in_flight.load(Ordering::SeqCst) {
                return;
            }
            let leaves = live_leaves(results_dir, heartbeat_ms);
            if leaves.is_empty() {
                return;
            }
            self.sample_with(results_dir, leaves, crate::process_listing::list_processes);
        }
        #[cfg(not(windows))]
        {
            let _ = (results_dir, heartbeat_ms);
        }
    }

    /// The listing seam: a test drives it with a slow stand-in.
    #[cfg(windows)]
    pub fn sample_with<F>(&self, results_dir: &Path, leaves: Vec<(String, u32)>, list: F)
    where
        F: FnOnce() -> Result<HashMap<u32, crate::process_listing::ProcInfo>, String> + Send + 'static,
    {
        if self.in_flight.swap(true, Ordering::SeqCst) {
            return;
        }
        let seen = Arc::clone(&self.seen);
        let in_flight = Arc::clone(&self.in_flight);
        let results_dir = results_dir.to_path_buf();
        std::thread::spawn(move || {
            if let Ok(procs) = list() {
                for (id, pid) in leaves {
                    let fresh: Vec<(u32, i64)> =
                        crate::process_listing::live_descendants(&procs, pid)
                            .into_iter()
                            .filter(|(p, c)| {
                                let known = seen.lock().unwrap();
                                !known.get(&id).is_some_and(|s| s.contains(&(*p, *c)))
                            })
                            .collect();
                    if fresh.is_empty() {
                        continue;
                    }
                    {
                        let mut known = seen.lock().unwrap();
                        let set = known.entry(id.clone()).or_default();
                        for proc in &fresh {
                            set.insert(*proc);
                        }
                    }
                    let procs_json: Vec<_> = fresh
                        .iter()
                        .map(|(p, c)| json!({ "pid": p, "createdMs": c }))
                        .collect();
                    let _ = crate::results::log::append_run_log(
                        &results_dir,
                        &json!({
                            "ts": clock::ms_to_iso(clock::now_ms()),
                            "event": "leaf-tree",
                            "id": id,
                            "atMs": clock::now_ms(),
                            "procs": procs_json,
                        }),
                    );
                }
            }
            in_flight.store(false, Ordering::SeqCst);
        });
    }
}

/// The leaves that have not settled and were not swept yet.
#[cfg(windows)]
fn live_leaves(results_dir: &Path, heartbeat_ms: i64) -> Vec<(String, u32)> {
    crate::leaf_records::read_leaf_records(results_dir, heartbeat_ms)
        .records
        .into_iter()
        .filter(|r| r.settled_ms.is_none() && !r.reaped)
        .map(|r| (r.id, r.pid))
        .collect()
}
