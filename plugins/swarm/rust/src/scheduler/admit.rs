//! Which ready leaves may start now: the memory floor, the valve, and the spawn itself.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};
use tokio::task::JoinSet;

use crate::clock;
use crate::governance::GovernanceIo;
use crate::inline_steps::inline_kind;
use crate::io::Io;
use crate::results::log::append_run_log;
use crate::scheduler::RunPlanOptions;
use crate::scheduler::closing::{deps_of, log_task_state};
use crate::scheduler::launch::{launch_leaf, tree_name};
use crate::scheduler::run_task::TaskRunResult;
use crate::scheduler::tree_group::TreeGroups;
use crate::task_state::TaskState;

/// The two free-memory thresholds the run loop keeps.
pub struct MemoryLimits {
    min_free_mb: u64,
    valve_free_mb: u64,
}

impl MemoryLimits {
    pub fn from_cfg(cfg: &Value) -> Self {
        Self {
            min_free_mb: cfg.get("minFreeMemMb").and_then(Value::as_u64).unwrap_or(0),
            valve_free_mb: cfg.get("valveFreeMemMb").and_then(Value::as_u64).unwrap_or(0),
        }
    }

    /// Free memory, measured only while leaves are running and some floor is set.
    pub fn avail_mb(&self, io: &Io, running_any: bool) -> Option<u64> {
        (running_any && (self.min_free_mb > 0 || self.valve_free_mb > 0))
            .then(|| io.available_mem_mb())
    }

    pub fn under_valve(&self, avail_mb: Option<u64>) -> bool {
        self.valve_free_mb > 0 && avail_mb.is_some_and(|a| a < self.valve_free_mb)
    }

    /// Too little memory to start another leaf. Under the valve a new one would be stopped next.
    pub fn low(&self, avail_mb: Option<u64>) -> bool {
        self.under_min(avail_mb) || self.under_valve(avail_mb)
    }

    pub fn under_min(&self, avail_mb: Option<u64>) -> bool {
        self.min_free_mb > 0 && avail_mb.is_some_and(|a| a < self.min_free_mb)
    }
}

/// The memory valve's memory of the run: which leaves it already stopped, and how often.
#[derive(Default)]
pub struct Valve {
    requeued: HashSet<String>,
    parks: usize,
    parked: bool,
    shown: bool,
    last_stop_ms: Option<i64>,
}

impl Valve {
    pub fn parks(&self) -> usize {
        self.parks
    }

    /// Whether the valve stopped this leaf, forgetting the stop.
    pub fn was_requeued(&mut self, id: &str) -> bool {
        self.requeued.remove(id)
    }

    /// Stop the newest leaf while the machine is under the valve: at most one leaf per
    /// heartbeat, so a run under pressure loses a leaf a beat, not a loop pass.
    fn check(
        &mut self,
        results_dir: &Path,
        under_valve: bool,
        avail_mb: Option<u64>,
        running_order: &[(String, Arc<AtomicBool>)],
        now_ms: i64,
        heartbeat_ms: i64,
    ) {
        if under_valve
            && running_order.len() > 1
            && self
                .last_stop_ms
                .is_none_or(|last| now_ms.saturating_sub(last) >= heartbeat_ms)
            && let Some((victim_id, victim_cancel)) = running_order.last()
            && !self.requeued.contains(victim_id)
        {
            victim_cancel.store(true, Ordering::Relaxed);
            self.requeued.insert(victim_id.clone());
            self.last_stop_ms = Some(now_ms);
            self.parks += 1;
            self.parked = true;
            let _ = append_run_log(
                results_dir,
                &json!({
                    "ts": clock::ms_to_iso(clock::now_ms()),
                    "event": "memory-valve",
                    "id": victim_id,
                    "freeMemMb": avail_mb.unwrap_or(0),
                }),
            );
        }
    }

    /// Whether leaf `id` must wait for free memory; a hold is counted, and shown, once per spell.
    fn hold(&mut self, results_dir: &Path, id: &str, low: bool) -> bool {
        if !low {
            return false;
        }
        if !self.parked {
            self.parks += 1;
            self.parked = true;
        }
        if !self.shown {
            self.shown = true;
            log_task_state(results_dir, id, &TaskState::Retrying, None);
            let row = json!({ "ts": clock::ms_to_iso(clock::now_ms()), "id": id, "event": "activity", "activity": "⏸ low memory" });
            let _ = append_run_log(results_dir, &row);
        }
        true
    }
}

/// Whether a dependency finished in a way that lets what follows it start.
pub fn settled_ok(states: &HashMap<String, TaskState>, id: &str) -> bool {
    states.get(id).is_some_and(TaskState::is_settled_ok)
}

/// Pending leaves whose dependencies have all settled.
pub fn ready_tasks(tasks: &[Value], states: &HashMap<String, TaskState>) -> Vec<Value> {
    tasks
        .iter()
        .filter(|t| {
            let Some(id) = t.get("id").and_then(Value::as_str) else {
                return false;
            };
            states.get(id) == Some(&TaskState::Pending)
                && inline_kind(t).is_none()
                && deps_of(t)
                    .iter()
                    .all(|d| settled_ok(states, d))
        })
        .cloned()
        .collect()
}

/// Start as many ready leaves as the concurrency limit and the memory floors allow,
/// returning how many were started.
#[allow(clippy::too_many_arguments)]
pub fn admit_ready(
    tasks: &[Value],
    concurrency: usize,
    running: &mut HashSet<String>,
    running_order: &mut Vec<(String, Arc<AtomicBool>)>,
    valve: &mut Valve,
    opened_trees: &mut HashSet<String>,
    states: &mut HashMap<String, TaskState>,
    results: &HashMap<String, Value>,
    bases: &HashMap<String, String>,
    cfg: &Value,
    opts: &RunPlanOptions<'_>,
    join_set: &mut JoinSet<(String, TaskRunResult)>,
    limits: &MemoryLimits,
    cold_ids: &HashSet<String>,
) -> usize {
    let ready = ready_tasks(tasks, states);
    let mut avail_mb = limits.avail_mb(opts.io, !running.is_empty());
    if !limits.low(avail_mb) {
        valve.parked = false;
        valve.shown = false;
    }
    valve.check(
        opts.results_dir,
        limits.under_valve(avail_mb),
        avail_mb,
        running_order,
        opts.io.now_ms(),
        crate::config::heartbeat_ms(cfg),
    );

    let mut started = 0usize;
    let mut groups: Option<TreeGroups> = None;
    for t in ready {
        if running.len() >= concurrency {
            break;
        }
        if !running.is_empty() {
            // The first leaf of a run is never gated; the rest of its batch is measured now.
            if avail_mb.is_none() {
                avail_mb = limits.avail_mb(opts.io, true);
            }
            if valve.hold(opts.results_dir, t["id"].as_str().unwrap_or("leaf"), limits.low(avail_mb)) {
                break;
            }
        }
        let id = t
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("leaf")
            .to_string();
        if id == crate::leaf_ids::DIGEST_ID
            && let Some(dir) = t.get("cwd").and_then(Value::as_str)
        {
            let _ = std::fs::create_dir_all(dir);
        }
        let tree = tree_name(&t);
        let first_use = tree.as_ref().is_some_and(|n| opened_trees.insert(n.clone()));
        let reset_tree = opts.force && first_use;
        let cold = opts.force || cold_ids.contains(&id);
        let groups = groups.get_or_insert_with(|| TreeGroups::of(tasks));
        let owns_tree = tree.as_deref().is_none_or(|name| groups.owns(name, &id));
        let members = tree
            .as_deref()
            .map(|name| groups.members_of(name).to_vec())
            .unwrap_or_default();
        let leaf_cancel = Arc::new(AtomicBool::new(false));
        states.insert(id.clone(), TaskState::Running);
        log_task_state(opts.results_dir, &id, &TaskState::Running, None);
        running.insert(id.clone());
        running_order.push((id.clone(), Arc::clone(&leaf_cancel)));
        started += 1;

        spawn_leaf(
            join_set,
            t,
            id,
            owns_tree,
            members,
            results,
            bases,
            cfg,
            opts,
            reset_tree,
            cold,
            leaf_cancel,
        );
    }
    started
}

/// Hand one leaf to the run loop's join set. The snapshots are taken here so that the
/// spawned task owns everything it reads.
#[allow(clippy::too_many_arguments)]
fn spawn_leaf(
    join_set: &mut JoinSet<(String, TaskRunResult)>,
    task: Value,
    id: String,
    owns_tree: bool,
    members: Vec<String>,
    results: &HashMap<String, Value>,
    bases: &HashMap<String, String>,
    cfg: &Value,
    opts: &RunPlanOptions<'_>,
    reset_tree: bool,
    cold: bool,
    leaf_cancel: Arc<AtomicBool>,
) {
    let dep_snap = results.clone();
    let bases_snap = bases.clone();
    let cfg_snap = cfg.clone();
    let io_snap = Io {
        env: opts.io.env.clone(),
        http: opts.io.http.clone(),
        now_override: opts.io.now_override,
        free_mem_mb_override: opts.io.free_mem_mb_override.clone(),
        exit_drain_ms: opts.io.exit_drain_ms,
        max_lines: opts.io.max_lines,
    };
    let plugin_root = opts.plugin_root.to_path_buf();
    let results_dir_buf = opts.results_dir.to_path_buf();
    let home = opts.governance_io.home.clone();
    let tree_roots = opts.governance_io.tree_roots.clone();
    let retry_delay_ms = opts.governance_io.retry_delay_ms;

    join_set.spawn(async move {
        let lookup = |p: &Path| crate::git::repo_lookup(p);
        let gov = GovernanceIo {
            home,
            tree_roots,
            repo_lookup: &lookup,
            retry_delay_ms,
        };
        let res = launch_leaf(
            &task,
            &dep_snap,
            &bases_snap,
            &cfg_snap,
            &io_snap,
            &plugin_root,
            &results_dir_buf,
            &gov,
            reset_tree,
            cold,
            owns_tree,
            members,
            Some(leaf_cancel),
        )
        .await;
        (id, res)
    });
}
