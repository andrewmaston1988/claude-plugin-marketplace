use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::ask::{AskOptions, ask_leaf};
use crate::config::{heartbeat_ms, load as load_config};
use crate::error::Error;
use crate::flags::{get_flag, get_flags};
use crate::governance::GovernanceIo;
use crate::io::Io;
use crate::results::lock::{check_migrate_lock, claim_engine, release_engine};
use crate::scheduler::{RunPlanOptions, run_plan};
use crate::ui;
use crate::validate_plan::validate_plan;
use crate::validated::{confirm_line, consume_token, issue_token, validation_key};

#[derive(Debug, PartialEq, Eq)]
enum SignalAction {
    StopWritten,
    ExitNow,
}

/// One stop path for every signal: the first writes the stop file the run loop already
/// polls, a second exits at once.
fn request_signal_stop(results_dir: &Path, reason: &str, stopped: &AtomicBool) -> SignalAction {
    if stopped.swap(true, Ordering::SeqCst) {
        return SignalAction::ExitNow;
    }
    let _ = crate::results::log::write_stop(results_dir, reason);
    SignalAction::StopWritten
}

#[cfg(unix)]
fn spawn_signal_handlers(rt: &tokio::runtime::Runtime, results_dir: &Path) {
    use tokio::signal::unix::{SignalKind, signal};
    let dir = results_dir.to_path_buf();
    rt.spawn(async move {
        let (Ok(mut interrupt), Ok(mut terminate), Ok(mut hangup)) = (
            signal(SignalKind::interrupt()),
            signal(SignalKind::terminate()),
            signal(SignalKind::hangup()),
        ) else {
            return;
        };
        let stopped = AtomicBool::new(false);
        loop {
            let reason = tokio::select! {
                _ = interrupt.recv() => "signal:SIGINT",
                _ = terminate.recv() => "signal:SIGTERM",
                _ = hangup.recv() => "signal:SIGHUP",
            };
            if request_signal_stop(&dir, reason, &stopped) == SignalAction::ExitNow {
                std::process::exit(130);
            }
        }
    });
}

#[cfg(not(unix))]
fn spawn_signal_handlers(rt: &tokio::runtime::Runtime, results_dir: &Path) {
    let dir = results_dir.to_path_buf();
    rt.spawn(async move {
        let stopped = AtomicBool::new(false);
        loop {
            if tokio::signal::ctrl_c().await.is_err() {
                return;
            }
            if request_signal_stop(&dir, "signal:SIGINT", &stopped) == SignalAction::ExitNow {
                std::process::exit(130);
            }
        }
    });
}

fn confirm_key(
    env_map: &HashMap<String, String>,
    manifest_files: &[PathBuf],
    args_val: Option<&serde_json::Value>,
) -> Result<String, Error> {
    if let Some(k) = env_map.get("SWARM_CONFIRM_KEY").filter(|s| !s.is_empty()) {
        return Ok(k.clone());
    }
    Ok(validation_key(manifest_files, args_val)?)
}

fn configured_tree_roots(cfg: &serde_json::Value, state_dir: &Path) -> Vec<PathBuf> {
    let legacy = env::var("SWARM_LEGACY_TREE_ROOTS").ok();
    crate::tree_records::tree_roots_for(Some(cfg), state_dir, legacy.as_deref())
}

fn parse_and_validate_redo(rest: &[String], plan: &serde_json::Value) -> Result<Vec<String>, String> {
    let force = rest.iter().any(|a| a == "--force");
    let raw_redo = get_flags("redo", rest);
    let has_redo_flag = rest.iter().any(|a| a == "--redo" || a.starts_with("--redo="));
    if has_redo_flag && force {
        return Err("--redo cannot be combined with --force".to_string());
    }
    let redo: Vec<String> = raw_redo
        .into_iter()
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if has_redo_flag && redo.is_empty() {
        return Err("--redo requires at least one task id".to_string());
    }
    if !redo.is_empty() {
        let known: std::collections::HashSet<&str> = plan
            .get("tasks")
            .and_then(serde_json::Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.get("id").and_then(serde_json::Value::as_str))
                    .collect()
            })
            .unwrap_or_default();
        let unknown: Vec<&str> = redo
            .iter()
            .map(String::as_str)
            .filter(|id| !known.contains(id) && *id != crate::leaf_ids::DIGEST_ID)
            .collect();
        if !unknown.is_empty() {
            return Err(format!("--redo names unknown task id(s): {}", unknown.join(", ")));
        }
    }
    Ok(redo)
}

/// Native `swarm run <ref> [--args …] [--resolved]` preview (without `--confirm`).
pub fn run_preview(
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if rest.is_empty() {
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    let cwd = env::current_dir()?;
    let env_map: HashMap<String, String> = env::vars().collect();

    let validated = match validate_plan(&rest, plugin_root, state_dir, &cwd, &env_map, false) {
        Ok(v) => v,
        Err(msg) => {
            ui::err(&msg);
            return Ok(1);
        }
    };
    if validated.code != 0 {
        return Ok(validated.code);
    }
    if let Err(msg) = parse_and_validate_redo(&rest, &validated.plan) {
        ui::err(&msg);
        return Ok(1);
    }

    let args_val = validated
        .args
        .as_ref()
        .map(|m| serde_json::Value::Object(m.clone()));
    let key = confirm_key(&env_map, &validated.manifest_files, args_val.as_ref())?;
    let token = issue_token(state_dir, &key)?;
    ui::out(&confirm_line(&rest[0], args_val.as_ref(), &token));
    Ok(0)
}

/// Native `swarm run <ref> --confirm <token> [--force] [--redo <id>]` dispatch.
pub fn run_dispatch(
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if rest.is_empty() {
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    if let Err(e) = check_migrate_lock(state_dir) {
        ui::err(&e.to_string());
        return Ok(1);
    }

    let cwd = env::current_dir()?;
    let env_map: HashMap<String, String> = env::vars().collect();
    let validated = match validate_plan(&rest, plugin_root, state_dir, &cwd, &env_map, true) {
        Ok(v) => v,
        Err(msg) => {
            ui::err(&msg);
            return Ok(1);
        }
    };
    if validated.code != 0 {
        return Ok(validated.code);
    }

    let force = rest.iter().any(|a| a == "--force");
    let skip_reclaim = rest.iter().any(|a| a == "--skip-reclaim");
    let redo = match parse_and_validate_redo(&rest, &validated.plan) {
        Ok(r) => r,
        Err(msg) => {
            ui::err(&msg);
            return Ok(1);
        }
    };

    let args_val = validated
        .args
        .as_ref()
        .map(|m| serde_json::Value::Object(m.clone()));
    let key = confirm_key(&env_map, &validated.manifest_files, args_val.as_ref())?;

    let preconfirmed = env_map.get("SWARM_CONFIRMED").map(String::as_str) == Some("1");
    if !preconfirmed {
        let token = get_flag("confirm", &rest).unwrap_or_default();
        if token.is_empty() || !consume_token(state_dir, &key, token) {
            ui::err("confirm token is missing, expired, or already used — re-confirm with the fresh token below:");
            let fresh = issue_token(state_dir, &key)?;
            ui::out(&confirm_line(&rest[0], args_val.as_ref(), &fresh));
            return Ok(1);
        }
    }

    let plan = validated.plan;
    let results_dir_str = plan
        .get("resultsDir")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| Error::with_code("plan is missing resultsDir", 1))?;
    let results_dir = PathBuf::from(results_dir_str);
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .map_err(|e| Error::with_code(e, 1))?;
    let hb_ms = heartbeat_ms(&cfg);

    let claim = match claim_engine(&results_dir, hb_ms, "run") {
        Ok(c) => c,
        Err(e) => {
            ui::err(&e.to_string());
            return Ok(1);
        }
    };

    if let Ok(raw) = std::env::var(crate::wsl::run_record::RECORD_ENV)
        && let Err(e) = crate::wsl::run_record::file_record(&results_dir, &raw)
    {
        ui::err(&format!("swarm: could not record where this run executes: {e}"));
    }

    let io = Io::live();
    let lookup = |p: &Path| crate::git::repo_lookup(p);
    let gov = GovernanceIo {
        home: state_dir.to_path_buf(),
        tree_roots: configured_tree_roots(&cfg, state_dir),
        repo_lookup: &lookup,
        retry_delay_ms: 1_000,
    };

    crate::scheduler::preflight::refresh_usage(&cfg, state_dir, &plan);

    let rt = tokio::runtime::Runtime::new()
        .map_err(|e| Error::with_code(format!("tokio runtime: {e}"), 1))?;
    // Before the handlers: clearing it later would erase a stop the operator has just asked for.
    crate::results::log::clear_stop(&results_dir);
    spawn_signal_handlers(&rt, &results_dir);
    let run_res = rt.block_on(run_plan(
        &plan,
        &cfg,
        &RunPlanOptions {
            plugin_root,
            results_dir: &results_dir,
            dispatch_cwd: &cwd,
            force,
            redo: &redo,
            skip_reclaim,
            io: &io,
            governance_io: &gov,
        },
    ));
    release_engine(&claim);

    match run_res {
        Ok(summary) => {
            ui::out(&summary.closing_text);
            Ok(if summary.ok { 0 } else { 1 })
        }
        Err(msg) => {
            ui::err(&msg);
            // The Ubuntu service reads this line to find the branches finished before the error.
            ui::out(&format!("resultsDir: {}", results_dir.display()));
            Ok(1)
        }
    }
}

/// Native `swarm ask <dir> <taskId> <question> [--model <m>]`.
pub fn run_ask(
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let model = get_flag("model", &rest).map(str::to_string);
    let mut positional = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        if rest[i] == "--model" {
            i += 2;
            continue;
        }
        if !rest[i].starts_with("--") {
            positional.push(rest[i].as_str());
        }
        i += 1;
    }
    if positional.len() < 3 {
        ui::err("usage: swarm ask <resultsDir> <taskId> <question> [--model <model>]");
        return Ok(1);
    }
    let results_dir = PathBuf::from(positional[0]);
    let task_id = positional[1];
    let question = positional[2..].join(" ");
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .map_err(|e| Error::with_code(e, 1))?;
    let io = Io::live();
    let lookup = |p: &Path| crate::git::repo_lookup(p);
    let gov = GovernanceIo {
        home: state_dir.to_path_buf(),
        tree_roots: configured_tree_roots(&cfg, state_dir),
        repo_lookup: &lookup,
        retry_delay_ms: 1_000,
    };

    let rt = tokio::runtime::Runtime::new()
        .map_err(|e| Error::with_code(format!("tokio runtime: {e}"), 1))?;
    match rt.block_on(ask_leaf(
        &results_dir,
        task_id,
        &question,
        &cfg,
        &AskOptions {
            plugin_root,
            state_dir,
            model_override: model.as_deref(),
            io: &io,
            governance_io: &gov,
        },
    )) {
        Ok(entry) => {
            if let Some(ans) = entry.get("answer").and_then(serde_json::Value::as_str) {
                ui::out(ans);
            }
            Ok(if entry.get("ok").and_then(serde_json::Value::as_bool) == Some(true) {
                0
            } else {
                1
            })
        }
        Err(msg) => {
            ui::err(&msg);
            Ok(1)
        }
    }
}

/// Native `swarm validate` — retired command matching `scripts/cmd-validate.mjs`.
pub fn run_validate(
    argv: &[OsString],
    _plugin_root: &Path,
    _state_dir: &Path,
) -> Result<i32, Error> {
    let target = argv
        .get(1)
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("<manifest.json>");
    ui::err(&format!("swarm: validate is gone — run `swarm run {target}`"));
    Ok(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_signal_writes_the_stop_file_and_a_second_exits() {
        let dir = crate::temp_dir::swarm_temp_dir("signal-stop").unwrap();
        let stopped = AtomicBool::new(false);
        assert_eq!(
            request_signal_stop(&dir, "signal:SIGINT", &stopped),
            SignalAction::StopWritten
        );
        assert_eq!(
            crate::results::log::stop_requested(&dir).as_deref(),
            Some("signal:SIGINT")
        );
        assert_eq!(
            request_signal_stop(&dir, "signal:SIGINT", &stopped),
            SignalAction::ExitNow
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
