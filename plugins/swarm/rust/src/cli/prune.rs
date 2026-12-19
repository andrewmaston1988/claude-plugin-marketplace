use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::cli::has_mirror_mark;
use crate::config::{heartbeat_ms, load as load_config, worktree_branch_prefix};
use crate::error::Error;
use crate::host::current_host_id;
use crate::leaf_records::read_leaf_records;
use crate::paths;
use crate::prune::execute::{execute_prune, format_prune, gone, work_counts};
use crate::prune::plan::{
    PlanRow, checkout_base, is_blocker, is_held_back, plan as plan_prune, run_for_prune,
};
use crate::prune::taken::read_taken;
use crate::reclaim::reclaim_tree;
use crate::results::lock::{check_migrate_lock, claim_engine, release_engine};
use crate::results::store::write_summary;
use crate::roots::normalize_for_compare;
use crate::runlog::run_liveness;
use crate::tree_records::list_tree_records;
use crate::ui;

fn env_bases(val: Option<&str>) -> Vec<String> {
    let Some(raw) = val else {
        return Vec::new();
    };
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    arr.into_iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .collect()
}

fn row_label(row: &PlanRow) -> String {
    format!(
        "{} {}",
        row.path.as_deref().unwrap_or("(no tree)"),
        row.branch.as_deref().unwrap_or("(detached)")
    )
}

fn dir_count(n: usize, word: &str, plural: &str) -> String {
    format!("{n} {}", if n == 1 { word } else { plural })
}

fn row_count(n: usize) -> String {
    format!("{n} row{}", if n == 1 { "" } else { "s" })
}

fn size_text(bytes: u64) -> String {
    if bytes >= 1024 * 1024 * 1024 {
        format!("{:.2} GB", bytes as f64 / (1024.0 * 1024.0 * 1024.0))
    } else if bytes >= 1024 * 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else if bytes >= 1024 {
        format!("{:.1} kB", bytes as f64 / 1024.0)
    } else {
        format!("{bytes} B")
    }
}

fn kept_detail(row: &PlanRow) -> String {
    let mut parts = Vec::new();
    let wc = work_counts(row).join(", ");
    if !wc.is_empty() {
        parts.push(wc);
    }
    if is_held_back(row) {
        let p = row.path.as_deref().unwrap_or("");
        let n = row.entries.unwrap_or(0);
        parts.push(format!(
            "unlinked directory {p} ({})",
            dir_count(n, "entry", "entries")
        ));
    }
    if let Some(t) = &row.taken {
        parts.push(t.clone());
    }
    if parts.is_empty() {
        "still present".to_string()
    } else {
        parts.join("; ")
    }
}

fn same_host(a: &str, b: &str) -> bool {
    a == b || (a.starts_with("wsl:") && b.starts_with("wsl:") && a.eq_ignore_ascii_case(b))
}

fn prune_refusal(dir: &Path, hb_ms: i64) -> Option<String> {
    // Refuse foreign-host / WSL-mirrored runs at the native boundary before planning or mutating.
    if has_mirror_mark(dir) {
        return Some(format!(
            "swarm: {} is a WSL-hosted run — prune it via the WSL service or from inside its distro.",
            dir.display()
        ));
    }
    if !dir.join("run.log").exists() {
        return Some(format!("swarm: no run at {} (no run.log)", dir.display()));
    }
    let self_host = current_host_id();
    let recs = read_leaf_records(dir, hb_ms).records;
    if let Some(foreign) = recs
        .iter()
        .find(|r| r.host.as_deref().is_some_and(|h| !same_host(h, &self_host)))
    {
        return Some(format!(
            "swarm: {} — its leaves ran on {}, not {self_host}; prune it from there.",
            dir.display(),
            foreign.host.as_deref().unwrap_or("")
        ));
    }
    let live = run_liveness(dir, hb_ms);
    if live.finished_ms.is_none() && live.stopped_ms.is_none() && live.aborted_ms.is_none() {
        return Some(format!(
            "swarm: {} is still running — stop it first before pruning.",
            dir.display()
        ));
    }
    None
}

/// Native `swarm prune <dir> [--dry-run] [--discard-unlanded]`.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let Some(target) = rest.iter().find(|a| !a.starts_with("--")) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    let dir = paths::clean_absolute(Path::new(target));
    let dry_run = rest.iter().any(|a| a == "--dry-run");
    let discard = rest.iter().any(|a| a == "--discard-unlanded");

    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));
    let hb_ms = heartbeat_ms(&cfg);
    if let Some(refusal) = prune_refusal(&dir, hb_ms) {
        ui::err(&refusal);
        return Ok(1);
    }

    if dry_run {
        let extra_legacy = env::var("SWARM_LEGACY_TREE_ROOTS").ok();
        let built = match run_for_prune(&dir, Some(&cfg), state_dir, extra_legacy.as_deref()) {
            Ok(b) => b,
            Err(msg) => {
                ui::err(&format!("swarm: {msg}"));
                return Ok(1);
            }
        };
        let prefix = worktree_branch_prefix(Some(&cfg));
        let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let mut extra_bases = Vec::new();
        if let Some(base) = checkout_base(&cwd, &built.repos, prefix) {
            extra_bases.push(base);
        }
        extra_bases.extend(env_bases(env::var("SWARM_LANDED_BASES").ok().as_deref()));
        let mut taken = HashMap::new();
        for toplevel in &built.repos {
            for (k, rec) in read_taken(state_dir, toplevel) {
                taken.insert(k, rec);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(3600);
        let planned = plan_prune(
            &built,
            Some(&cfg),
            state_dir,
            extra_legacy.as_deref(),
            &extra_bases,
            true,
            false,
            deadline,
            &taken,
        );
        if planned.rows.is_empty() {
            ui::out(&format!(
                "swarm: {} has no kept worktrees or branches — nothing to prune.",
                dir.display()
            ));
            return Ok(0);
        }
        let held_back: Vec<&PlanRow> = planned.rows.iter().filter(|r| is_held_back(r)).collect();
        let prunable: Vec<&PlanRow> = planned.rows.iter().filter(|r| !is_held_back(r)).collect();
        let blocked: Vec<&PlanRow> = prunable.iter().copied().filter(|r| is_blocker(r)).collect();
        let go: Vec<&PlanRow> = if discard {
            prunable.clone()
        } else {
            prunable.iter().copied().filter(|r| !is_blocker(r)).collect()
        };
        let mut stay: Vec<&PlanRow> = Vec::new();
        if !discard {
            stay.extend(blocked.iter().copied());
        }
        stay.extend(held_back.iter().copied());

        if !go.is_empty() {
            ui::out(&format_prune(&go, true));
        }
        let clearing: Vec<&PlanRow> = go.iter().copied().filter(|r| r.unlinked).collect();
        if !clearing.is_empty() {
            ui::out(&format!(
                "swarm: would clear {} left behind by a lost worktree link:",
                dir_count(clearing.len(), "directory", "directories")
            ));
            for row in clearing {
                ui::out(&format!("  {}", row.path.as_deref().unwrap_or("")));
            }
        }
        if !stay.is_empty() {
            ui::out(&format!(
                "swarm: would keep {} that still {} work:",
                row_count(stay.len()),
                if stay.len() == 1 { "holds" } else { "hold" }
            ));
            for row in &stay {
                ui::out(&format!("  {}: {}", row_label(row), kept_detail(row)));
            }
        }
        return Ok(0);
    }

    // Live prune: acquire engine claim + re-verify migration lock BEFORE planning and
    // deleting so ownership, dirtiness, lock state, and branch tips are fresh at deletion time.
    if let Err(e) = check_migrate_lock(state_dir) {
        ui::err(&format!("swarm: {e}"));
        return Ok(1);
    }
    let claim = match claim_engine(&dir, hb_ms, "pruning") {
        Ok(c) => c,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Ok(1);
        }
    };
    if let Err(e) = check_migrate_lock(state_dir) {
        release_engine(&claim);
        ui::err(&format!("swarm: {e}"));
        return Ok(1);
    }

    let outcome = (|| -> Result<i32, Error> {
        let extra_legacy = env::var("SWARM_LEGACY_TREE_ROOTS").ok();
        let built = match run_for_prune(&dir, Some(&cfg), state_dir, extra_legacy.as_deref()) {
            Ok(b) => b,
            Err(msg) => {
                ui::err(&format!("swarm: {msg}"));
                return Ok(1);
            }
        };
        let prefix = worktree_branch_prefix(Some(&cfg));
        let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        let mut extra_bases = Vec::new();
        if let Some(base) = checkout_base(&cwd, &built.repos, prefix) {
            extra_bases.push(base);
        }
        extra_bases.extend(env_bases(env::var("SWARM_LANDED_BASES").ok().as_deref()));
        let mut taken = HashMap::new();
        for toplevel in &built.repos {
            for (k, rec) in read_taken(state_dir, toplevel) {
                taken.insert(k, rec);
            }
        }
        let deadline = Instant::now() + Duration::from_secs(3600);
        let planned = plan_prune(
            &built,
            Some(&cfg),
            state_dir,
            extra_legacy.as_deref(),
            &extra_bases,
            true,
            false,
            deadline,
            &taken,
        );
        if planned.rows.is_empty() {
            ui::out(&format!(
                "swarm: {} has no kept worktrees or branches — nothing to prune.",
                dir.display()
            ));
            return Ok(0);
        }

        let held_back: Vec<&PlanRow> = planned.rows.iter().filter(|r| is_held_back(r)).collect();
        let prunable: Vec<&PlanRow> = planned.rows.iter().filter(|r| !is_held_back(r)).collect();
        let blocked: Vec<&PlanRow> = prunable.iter().copied().filter(|r| is_blocker(r)).collect();
        let go: Vec<&PlanRow> = if discard {
            prunable.clone()
        } else {
            prunable.iter().copied().filter(|r| !is_blocker(r)).collect()
        };
        let mut stay: Vec<&PlanRow> = Vec::new();
        if !discard {
            stay.extend(blocked.iter().copied());
        }
        stay.extend(held_back.iter().copied());
        let reclaim_names: Vec<String> = cfg
            .get("reclaimDirs")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();

        let failed_list = execute_prune(&go, &dir, Some(&cfg), state_dir, extra_legacy.as_deref());
        let failure_map: HashMap<usize, String> = failed_list.into_iter().collect();

        let mut removed: Vec<&PlanRow> = Vec::new();
        let mut refused: Vec<(&PlanRow, Option<String>)> = Vec::new();
        for (idx, row) in go.iter().enumerate() {
            if !failure_map.contains_key(&idx) && gone(row) {
                removed.push(row);
            } else {
                refused.push((row, failure_map.get(&idx).cloned()));
            }
        }

        if let Some(mut summary) = built.summary.clone() {
            if let Some(arr) = summary.get("worktreesKept").and_then(Value::as_array) {
                let survivors: Vec<Value> = arr
                    .iter()
                    .filter(|wt| {
                        wt.get("path")
                            .and_then(Value::as_str)
                            .is_some_and(|p| Path::new(p).exists())
                    })
                    .cloned()
                    .collect();
                if let Some(obj) = summary.as_object_mut() {
                    obj.insert("worktreesKept".to_string(), Value::Array(survivors));
                }
            }
            write_summary(&dir, &summary)
                .map_err(|e| Error::with_code(format!("update summary.json: {e}"), 1))?;
        }

        if !reclaim_names.is_empty() {
            // Positive ownership gate: only reclaim trees this run positively recorded.
            let owned_paths: std::collections::HashSet<String> = list_tree_records(&dir)
                .into_iter()
                .map(|r| normalize_for_compare(&r.path))
                .collect();
            for row in &stay {
                if is_held_back(row) {
                    continue;
                }
                let Some(p) = &row.path else {
                    continue;
                };
                if !owned_paths.contains(&normalize_for_compare(p)) || !Path::new(p).exists() {
                    continue;
                }
                match reclaim_tree(Path::new(p), &reclaim_names) {
                    Ok(done) if !done.removed.is_empty() => {
                        ui::out(&format!(
                            "reclaimed {} from {}",
                            size_text(done.bytes),
                            row_label(row)
                        ));
                    }
                    Ok(_) => {}
                    Err(e) => {
                        ui::err(&format!("could not reclaim {}: {e}", row_label(row)));
                    }
                }
            }
        }

        if !removed.is_empty() {
            ui::out(&format_prune(&removed, false));
        }
        for row in &stay {
            ui::err(&format!("  {}: {}", row_label(row), kept_detail(row)));
        }
        for (row, reason) in &refused {
            let wc = work_counts(row).join(", ");
            let first = reason
                .as_deref()
                .and_then(|s| s.lines().map(str::trim).find(|l| !l.is_empty()))
                .unwrap_or("still present");
            let head = if !wc.is_empty() { wc.as_str() } else { first };
            ui::err(&format!("  {}: {head}", row_label(row)));
            if let Some(r) = reason {
                for extra in r.lines().map(str::trim).filter(|l| !l.is_empty()).skip(1) {
                    ui::err(&format!("    {extra}"));
                }
            }
        }

        let discardable_count = stay.iter().filter(|r| !is_held_back(r)).count();
        if discardable_count > 0 {
            ui::err(&format!(
                "swarm: kept {} that still {} work — land or take it and prune again, or pass --discard-unlanded to destroy it",
                row_count(discardable_count),
                if discardable_count == 1 { "holds" } else { "hold" }
            ));
        }
        if !held_back.is_empty() {
            let paths: Vec<&str> = held_back.iter().filter_map(|r| r.path.as_deref()).collect();
            ui::err(&format!(
                "swarm: {} kept with a leftover directory prune will not clear — inspect and remove by hand: {}",
                row_count(held_back.len()),
                paths.join(", ")
            ));
        }
        if !refused.is_empty() {
            ui::err(&format!(
                "swarm: kept {} that git refused to remove — clear what git names above and prune again",
                row_count(refused.len())
            ));
        }

        Ok(if !stay.is_empty() || !refused.is_empty() { 1 } else { 0 })
    })();

    let _ = release_engine(&claim);
    outcome
}
