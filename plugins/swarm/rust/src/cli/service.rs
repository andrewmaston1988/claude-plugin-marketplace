use serde_json::Value;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::config::{heartbeat_ms, load as load_config, wsl_settings};
use crate::error::Error;
use crate::ui;
use crate::wsl::client::{STATUS_ANSWER_WAIT, health_once, hold_until_idle, service_base_url};
use crate::wsl::derived_config::expand_home;
use crate::wsl::distro::{read_token, run_in_distro};
use crate::wsl::doctor::{collect_local_probes, run_doctor};
use crate::wsl::exec::make_default_exec_handler;
use crate::wsl::lifecycle::{
    complete_agy_registration, ensure_token, install_unit_in_distro, render_install_sync_script,
    systemctl_user,
};
use crate::wsl::paths::win_to_wsl;
use crate::wsl::plugin_copy::{ensure_plugin_copy, plugin_identity};
use crate::wsl::run_dirs::service_runs_root;
use crate::wsl::service::{SNAPSHOT_PRUNE_MIN_AGE, ServiceConfig, start_service};

const VERBS: &[&str] = &[
    "install",
    "start",
    "stop",
    "restart",
    "status",
    "run",
    "hold",
    "doctor",
    "agy-complete",
    "copy",
];

fn plugin_version(plugin_root: &Path) -> String {
    std::fs::read_to_string(plugin_root.join("package.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_else(|| "0.0.0".to_string())
}

/// Native `swarm service <verb>` (`scripts/cmd-service.mjs`).
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let Some(verb) = rest.first().map(String::as_str) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    if !VERBS.contains(&verb) {
        crate::cli::usage::print_usage();
        return Ok(1);
    }

    if verb == "agy-complete" {
        let (Some(copy), Some(id)) = (rest.get(1), rest.get(2)) else {
            ui::err("usage: swarm service agy-complete <copyDir> <identity>");
            return Ok(1);
        };
        let done = complete_agy_registration(Path::new(copy), id)
            .map_err(|e| Error::with_code(e, 1))?;
        ui::out(if done { "agy-complete: true" } else { "agy-complete: false" });
        return Ok(0);
    }

    if verb == "copy" {
        let (Some(src), Some(dst)) = (rest.get(1), rest.get(2)) else {
            ui::err("usage: swarm service copy <srcPluginRoot> <copiesRoot>");
            return Ok(1);
        };
        let (id, path, complete) = ensure_plugin_copy(Path::new(src), Path::new(dst), Some(state_dir))
            .map_err(|e| Error::with_code(e, 1))?;
        ui::out(&format!("{} {} complete={complete}", id, path.display()));
        return Ok(0);
    }

    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));

    match verb {
        "doctor" => {
            let Some(settings) = wsl_settings(&cfg) else {
                return Err(Error::with_code(
                    "swarm: service doctor needs a wsl block — add \"wsl\": {\"distro\": \"<name>\"} to ~/.swarm/config.json",
                    1,
                ));
            };
            let mut probes = collect_local_probes(&cfg, plugin_root, state_dir);
            if let Ok(Some(tok)) = read_token(state_dir, true)
                && !tok.is_empty()
            {
                let base = service_base_url(settings.port);
                let rt = tokio::runtime::Runtime::new()
                    .map_err(|e| Error::with_code(format!("tokio runtime: {e}"), 1))?;
                if let Ok(h) = rt.block_on(health_once(&base, &tok, STATUS_ANSWER_WAIT)) {
                    probes.health_ok = true;
                    probes.health_version = h
                        .get("version")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    probes.live_count = h.get("live").and_then(Value::as_u64).unwrap_or(0) as usize;
                }
            }
            let results = run_doctor(&probes);
            for r in &results {
                let tag = if r.ok { "ok  " } else { "FAIL" };
                ui::out(&format!("{tag}  {:<26} {}", r.name, r.detail));
            }
            Ok(if results.iter().all(|r| r.ok) { 0 } else { 1 })
        }
        "install" => {
            let Some(settings) = wsl_settings(&cfg) else {
                return Err(Error::with_code(
                    "swarm: service install needs a wsl block — add \"wsl\": {\"distro\": \"<name>\"} to ~/.swarm/config.json",
                    1,
                ));
            };
            let _tok = ensure_token(state_dir).map_err(|e| Error::with_code(e, 1))?;
            let id = plugin_identity(plugin_root, Some(state_dir))
                .map_err(|e| Error::with_code(e, 1))?;
            let distro_home_res = run_in_distro(
                &settings.distro,
                "printf '%s\\n%s\\n' \"$HOME\" \"$PATH\"",
                Some(Duration::from_secs(15)),
            );
            let distro_lines: Vec<&str> = distro_home_res.stdout.lines().collect();
            let distro_home = distro_lines
                .first()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .unwrap_or("/root");
            let login_path = distro_lines
                .get(1)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/usr/local/bin:/usr/bin:/bin".to_string());
            let copies_root_linux = format!("{distro_home}/.swarm/plugin");
            let copy_dir = format!("{copies_root_linux}/{id}");
            let src_wsl = win_to_wsl(&plugin_root.to_string_lossy(), "/mnt");
            let swarm_home = win_to_wsl(&state_dir.to_string_lossy(), "/mnt");
            let sync_cmd =
                render_install_sync_script(&src_wsl, &copy_dir, distro_home, &swarm_home, &id);
            let sync_res =
                run_in_distro(&settings.distro, &sync_cmd, Some(Duration::from_secs(180)));
            if sync_res.status != Some(0) {
                return Err(Error::with_code(
                    format!(
                        "sync plugin copy failed: {}",
                        sync_res
                            .error
                            .unwrap_or_else(|| sync_res.stderr.trim().to_string())
                    ),
                    1,
                ));
            }
            install_unit_in_distro(&cfg, &copy_dir, &swarm_home, &login_path)
                .map_err(|e| Error::with_code(e, 1))?;
            ui::out("swarm service: installed and started.");
            Ok(0)
        }
        "start" | "stop" | "restart" => {
            let code = systemctl_user(&cfg, verb).map_err(|e| Error::with_code(e, 1))?;
            Ok(code)
        }
        "status" => {
            let Some(settings) = wsl_settings(&cfg) else {
                ui::err("swarm: no wsl block in config.json");
                return Ok(1);
            };
            let tok = read_token(state_dir, false)
                .map_err(|e| Error::with_code(e, 1))?
                .unwrap_or_default();
            let base = service_base_url(settings.port);
            let rt = tokio::runtime::Runtime::new()
                .map_err(|e| Error::with_code(format!("tokio runtime: {e}"), 1))?;
            match rt.block_on(health_once(&base, &tok, STATUS_ANSWER_WAIT)) {
                Ok(h) => {
                    ui::out(&format!(
                        "swarm-service: running on 127.0.0.1:{} (protocol={}, version={}, live={})",
                        settings.port,
                        h.get("protocol").and_then(Value::as_str).unwrap_or("?"),
                        h.get("version").and_then(Value::as_str).unwrap_or("?"),
                        h.get("live").and_then(Value::as_u64).unwrap_or(0),
                    ));
                    Ok(0)
                }
                Err(e) => {
                    ui::err(&format!("swarm-service: stopped ({e})"));
                    Ok(1)
                }
            }
        }
        "hold" => {
            let Some(settings) = wsl_settings(&cfg) else {
                return Ok(0);
            };
            let Ok(Some(tok)) = read_token(state_dir, true) else {
                return Ok(0);
            };
            let base = service_base_url(settings.port);
            let rt = tokio::runtime::Runtime::new()
                .map_err(|e| Error::with_code(format!("tokio runtime: {e}"), 1))?;
            rt.block_on(hold_until_idle(
                &base,
                &tok,
                Duration::from_secs(120),
                Duration::from_secs(5),
            ));
            Ok(0)
        }
        "run" => {
            let port = wsl_settings(&cfg)
        .map(|s| s.port)
        .unwrap_or(crate::config::DEFAULT_WSL_PORT);
            let state_clone = state_dir.to_path_buf();
            let read_tok = Arc::new(move || {
                read_token(&state_clone, false)?
                    .ok_or_else(|| "missing token".to_string())
            });
            let home_str = env::var("HOME")
                .or_else(|_| env::var("USERPROFILE"))
                .unwrap_or_else(|_| ".".to_string());
            let clone_root = wsl_settings(&cfg)
                .map(|s| PathBuf::from(expand_home(&s.clone_root, &home_str)));
            let runs_root = Some(service_runs_root(state_dir));
            // Sweep any stale snapshot dirs / refs older than 10 min left by previous sessions.
            let service_dir = PathBuf::from(&home_str).join(crate::wsl::paths::SERVICE_DIR);
            let _ = crate::wsl::repos::prune_stale_snapshots(
                &service_dir,
                clone_root.as_deref(),
                &std::collections::HashSet::new(),
                SNAPSHOT_PRUNE_MIN_AGE,
            );
            let svc_cfg = ServiceConfig {
                port,
                read_token: read_tok,
                version: plugin_version(plugin_root),
                clone_root: clone_root.clone(),
                runs_root,
                service_dir: Some(service_dir.clone()),
                snapshot_min_age: SNAPSHOT_PRUNE_MIN_AGE,
                heartbeat_ms: heartbeat_ms(&cfg),
                exec_handler: make_default_exec_handler(
                    plugin_root.to_path_buf(),
                    state_dir.to_path_buf(),
                    clone_root,
                    Some(service_dir),
                ),
            };
            let rt = tokio::runtime::Runtime::new()
                .map_err(|e| Error::with_code(format!("tokio runtime: {e}"), 1))?;
            rt.block_on(async {
                let running = start_service(svc_cfg)
                    .await
                    .map_err(|e| Error::with_code(e, 1))?;
                ui::out(&format!("swarm-service listening on {}", running.addr));
                #[cfg(unix)]
                {
                    let mut sigterm =
                        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                            .map_err(|e| Error::with_code(format!("sigterm handler: {e}"), 1))?;
                    tokio::select! {
                        _ = tokio::signal::ctrl_c() => {}
                        _ = sigterm.recv() => {}
                    }
                }
                #[cfg(not(unix))]
                {
                    let _ = tokio::signal::ctrl_c().await;
                }
                running.shutdown();
                Ok(0)
            })
        }
        _ => {
            crate::cli::usage::print_usage();
            Ok(1)
        }
    }
}
