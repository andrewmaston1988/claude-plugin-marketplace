use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::clock;
use crate::config::{heartbeat_ms, load as load_config};
use crate::discover::registered_for_run;
use crate::error::Error;
use crate::host::current_host_id;
use crate::leaf_records::read_leaf_records;
use crate::paths;
use crate::prune::plan::repos_from_manifest;
use crate::reap::{REAP_BUDGET_MS, ReapOptions, fallback_warning, reap_and_log};
use crate::results::lock::{check_migrate_lock, claim_engine, release_engine};
use crate::results::log::{append_run_log, stop_path};
use crate::results::store::write_summary;
use crate::runlog::{read_run, run_liveness};
use crate::tokens::Tokens;
use crate::ui;

use crate::host::same_host;

fn is_alive_state(state: &str) -> bool {
    matches!(state, "running" | "pending" | "retrying" | "queued")
}

fn record_dead_engine_stop(
    dir: &Path,
    cfg: &Value,
    state_dir: &Path,
    aborted_ms: i64,
    hb_ms: i64,
) -> Result<i32, Error> {
    let parsed = read_leaf_records(dir, hb_ms);
    let self_host = current_host_id();
    if let Some(foreign) = parsed
        .records
        .iter()
        .find(|r| r.host.as_deref().is_some_and(|h| !same_host(h, &self_host)))
    {
        ui::err(&format!(
            "swarm: {} — its leaves ran on {}, not {self_host}; stop it from there.",
            dir.display(),
            foreign.host.as_deref().unwrap_or("")
        ));
        return Ok(1);
    }

    if let Err(e) = check_migrate_lock(state_dir) {
        ui::err(&format!("swarm: {e}"));
        return Ok(1);
    }
    let claim = match claim_engine(dir, hb_ms, "recording the stop") {
        Ok(c) => c,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Ok(1);
        }
    };
    // Post-claim TOCTOU re-check: release immediately if a migration started in between.
    if let Err(e) = check_migrate_lock(state_dir) {
        release_engine(&claim);
        ui::err(&format!("swarm: {e}"));
        return Ok(1);
    }

    let outcome = (|| -> Result<i32, Error> {
        let reaped = if !parsed.records.is_empty() {
            let opts = ReapOptions {
                now_ms: clock::now_ms(),
                engine_alive: false,
                last_beat_ms: Some(aborted_ms),
                heartbeat_ms: hb_ms,
                protect: vec![std::process::id()],
            };
            reap_and_log(dir, &parsed.records, &opts)
        } else {
            Default::default()
        };

        append_run_log(
            dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "run-stop",
                "reason": "dead-engine",
            }),
        )
        .map_err(|e| Error::with_code(e.to_string(), 1))?;

        let run = read_run(dir, clock::now_ms(), hb_ms);
        let mut total_tokens = Tokens::default();
        let mut tasks_json = Vec::new();
        let mut stopped_ids = Vec::new();
        let mut blocked_ids = Vec::new();

        if let Some(ref r) = run {
            for t in &r.tasks {
                let state = if is_alive_state(&t.state) {
                    stopped_ids.push(t.id.clone());
                    "failed:stopped".to_string()
                } else {
                    if t.state == "blocked" {
                        blocked_ids.push(t.id.clone());
                    }
                    t.state.clone()
                };
                if let Some(tok) = t.tokens {
                    total_tokens = total_tokens.add(tok);
                }
                let res_path = dir.join("results").join(format!("{}.json", t.id));
                tasks_json.push(json!({
                    "id": t.id,
                    "model": t.model,
                    "state": state,
                    "durationMs": t.duration_ms,
                    "tokens": t.tokens.map(Tokens::to_value),
                    "resultPath": res_path.to_string_lossy(),
                }));
            }
        }

        let extra_legacy = std::env::var("SWARM_LEGACY_TREE_ROOTS").ok();
        let mut wt_memo = HashMap::new();
        let mut worktrees_kept: Vec<Value> = Vec::new();
        for repo in repos_from_manifest(dir) {
            if !Path::new(&repo).exists() {
                continue;
            }
            for reg in registered_for_run(
                Path::new(&repo),
                dir,
                Some(cfg),
                state_dir,
                extra_legacy.as_deref(),
                &mut wt_memo,
            ) {
                let Some(branch) = reg.branch else {
                    continue;
                };
                let name = Path::new(&reg.path)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_string();
                worktrees_kept.push(json!({
                    "name": name,
                    "branch": branch,
                    "path": reg.path,
                }));
            }
        }

        let started_iso = run
            .as_ref()
            .and_then(|r| r.started_ms)
            .map(clock::ms_to_iso)
            .unwrap_or_else(|| clock::ms_to_iso(clock::now_ms()));
        let summary = json!({
            "started": started_iso,
            "finished": clock::ms_to_iso(clock::now_ms()),
            "stopped": true,
            "stopReason": "dead-engine",
            "tasks": tasks_json,
            "blocked": blocked_ids,
            "worktreesKept": worktrees_kept,
            "totalTokens": total_tokens.to_value(),
        });
        write_summary(dir, &summary).map_err(|e| Error::with_code(e.to_string(), 1))?;

        let touched = if reaped.killed.is_empty() {
            "no process touched".to_string()
        } else {
            let mut ids_seen = HashSet::new();
            let ids: Vec<&str> = reaped
                .killed
                .iter()
                .filter(|k| ids_seen.insert(k.id.as_str()))
                .map(|k| k.id.as_str())
                .collect();
            let pids: Vec<String> = reaped.killed.iter().map(|k| k.pid.to_string()).collect();
            format!("reaped {} (pid {})", ids.join(", "), pids.join(", "))
        };
        ui::out(&format!(
            "swarm: {} — engine appears dead (stale heartbeat, no summary). Recorded run-stop; {touched}.",
            dir.display()
        ));
        if let Some(fail) = &reaped.failure {
            ui::out(&fallback_warning(&fail.ids, Some(&fail.reason)));
        }
        let stopped_text = if stopped_ids.is_empty() {
            "(none — every leaf had already settled)".to_string()
        } else {
            stopped_ids.join(", ")
        };
        ui::out(&format!("marked failed:stopped: {stopped_text}"));
        if !worktrees_kept.is_empty() {
            ui::out(&format!(
                "kept {} worktree(s) — prune with: swarm prune {}",
                worktrees_kept.len(),
                dir.display()
            ));
        }
        Ok(0)
    })();

    release_engine(&claim);
    outcome
}

/// Native `swarm stop <dir>`.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let Some(target) = argv.get(1).and_then(|s| s.to_str()) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    let dir = paths::clean_absolute(Path::new(target));
    let cfg_override = std::env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));
    if crate::cli::has_mirror_mark(&dir)
        && let Some(settings) = crate::config::wsl_settings(&cfg)
    {
        let token = crate::wsl::distro::read_token(state_dir, false)
            .ok()
            .flatten()
            .unwrap_or_default();
        if token.is_empty() {
            ui::err("swarm: WSL service token missing — run `swarm service install`");
            return Ok(1);
        }
        let base = crate::wsl::client::service_base_url(settings.port);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| Error::with_code(e.to_string(), 1))?;
        match rt.block_on(crate::wsl::client::stop_wsl_run(&dir, &base, &token)) {
            Ok(()) => {
                ui::out(&format!("swarm: {} stop requested on WSL service.", dir.display()));
                return Ok(0);
            }
            Err(e) => {
                ui::err(&format!("swarm: could not stop WSL run: {e}"));
                return Ok(1);
            }
        }
    }
    let hb_ms = heartbeat_ms(&cfg);
    let live = run_liveness(&dir, hb_ms);

    if live.finished_ms.is_some() {
        ui::err(&format!(
            "swarm: {} already finished — nothing to stop.",
            dir.display()
        ));
        return Ok(1);
    }
    if live.stopped_ms.is_some() {
        ui::err(&format!(
            "swarm: {} already stopped — nothing to stop.",
            dir.display()
        ));
        return Ok(1);
    }
    if let Some(aborted_ms) = live.aborted_ms {
        return record_dead_engine_stop(&dir, &cfg, state_dir, aborted_ms, hb_ms);
    }

    fs::write(stop_path(&dir), "")?;
    let poll_ms = (hb_ms / 2).max(25) as u64;
    let wait_ms = (hb_ms as u64)
        .saturating_mul(2)
        .saturating_add(REAP_BUDGET_MS);
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(poll_ms));
        let l = run_liveness(&dir, hb_ms);
        if l.finished_ms.is_some() || l.stopped_ms.is_some() {
            ui::out(&format!("swarm: {} stopped.", dir.display()));
            let parsed = read_leaf_records(&dir, hb_ms);
            if !parsed.reap_failed.is_empty() {
                ui::out(&fallback_warning(&parsed.reap_failed, None));
            }
            return Ok(0);
        }
    }
    ui::err(&format!(
        "swarm: engine did not respond within {}s — if it is wedged, end its process and run stop again to record it.",
        (wait_ms + 500) / 1000
    ));
    Ok(1)
}
