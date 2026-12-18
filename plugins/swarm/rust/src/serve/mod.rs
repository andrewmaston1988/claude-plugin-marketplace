pub mod assets;
pub mod daemon;
pub mod estate;
pub mod log;
pub mod model;
pub mod routes;
pub mod server;
pub mod tray;

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use crate::cli::usage;
use crate::config;
use crate::error::Error;
use crate::flags::get_flag;
use crate::fsx;
use crate::host;
use crate::http;
use crate::markers::now_ms;
use crate::net;
use crate::node;
use crate::process;
use crate::serve::daemon::{BindFailureAction, PidRecord};
use crate::serve::log::DaemonLog;
use crate::serve::model::ModelHost;
use crate::serve::routes::RouteConfig;
use crate::serve::server::ServerOptions;
use crate::ui;

fn config_file_path(state_dir: &Path) -> PathBuf {
    env::var_os("SWARM_CONFIG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("config.json"))
}

fn load_merged_config(plugin_root: &Path, state_dir: &Path) -> Value {
    let override_path = env::var_os("SWARM_CONFIG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    config::load(plugin_root, state_dir, override_path.as_deref())
        .unwrap_or_else(|_| json!({}))
}

fn set_dashboard_enabled(state_dir: &Path, want: bool) -> Result<PathBuf, Error> {
    let path = config_file_path(state_dir);
    let mut doc = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    if !doc.get("dashboard").is_some_and(Value::is_object) {
        doc["dashboard"] = json!({});
    }
    doc["dashboard"]["enabled"] = Value::Bool(want);
    let text = serde_json::to_string_pretty(&doc).map_err(|e| Error::new(e.to_string()))?;
    fsx::write_text_atomic(&path, &(text + "\n"))?;
    Ok(path)
}

fn installed_version(home: &Path) -> Option<(PathBuf, String)> {
    let reg_override = env::var("SWARM_PLUGIN_REGISTRY").ok();
    let install_path = host::resolve_installed(home, reg_override.as_deref()).ok()?;
    let ver = install_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .unwrap_or_default();
    Some((install_path, ver))
}

fn print_tls_hints(scheme: &str, port: u16, state_dir: &Path) {
    if scheme != "https" {
        return;
    }
    let ca_path = state_dir.join("tls").join("ca.crt");
    let first_url = net::url_lines(port, scheme, None, None)
        .into_iter()
        .next()
        .unwrap_or_else(|| format!("https://localhost:{port}/"));
    ui::out(&format!(
        "dashboard: install the CA on this PC and each phone from {first_url}swarm-ca.crt"
    ));
    ui::out(&format!(
        "  trust it once: {}",
        daemon::host_trust_hint(&ca_path)
    ));
}

pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let verb = rest
        .first()
        .filter(|s| !s.starts_with("--"))
        .map(String::as_str)
        .unwrap_or("start");

    let cfg = load_merged_config(plugin_root, state_dir);
    let dash = cfg.get("dashboard").cloned().unwrap_or_else(|| json!({}));
    let default_port = dash.get("port").and_then(Value::as_u64).unwrap_or(7331) as u16;
    let port = get_flag("port", &rest)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(default_port);
    let bind = get_flag("bind", &rest)
        .map(str::to_string)
        .unwrap_or_else(|| {
            dash.get("bind")
                .and_then(Value::as_str)
                .unwrap_or("0.0.0.0")
                .to_string()
        });
    let cfg_scheme = if dash.get("https").and_then(Value::as_bool) == Some(true) {
        "https"
    } else {
        "http"
    };
    let shim_path = state_dir.join("serve.mjs");
    let user_home = crate::paths::home().unwrap_or_else(|_| state_dir.to_path_buf());
    let installed = installed_version(&user_home);
    let installed_ver = installed.as_ref().map(|(_, v)| v.as_str());

    match verb {
        "stop" => {
            let rec = daemon::read_pid(state_dir);
            let Some(pid) = rec.as_ref().map(|r| r.pid).filter(|&p| p != 0 && process::is_alive(p)) else {
                ui::out("dashboard: not running");
                daemon::clear_pid(state_dir);
                return Ok(0);
            };
            if !process::terminate(pid) {
                ui::err(&format!("dashboard: could not stop pid {pid}"));
                return Ok(1);
            }
            daemon::clear_pid(state_dir);
            ui::out(&format!("dashboard: stopped pid {pid}"));
            return Ok(0);
        }
        "status" => {
            let rec = daemon::read_pid(state_dir);
            let alive = rec.as_ref().is_some_and(|r| process::is_alive(r.pid));
            let startup_dir = daemon::default_startup_dir();
            let (code, lines) = daemon::status_report(
                rec.as_ref(),
                alive,
                installed_ver,
                port,
                startup_dir.as_deref(),
                &shim_path,
            );
            for line in lines {
                ui::out(&line);
            }
            return Ok(code);
        }
        "enable" | "disable" => {
            let want = verb == "enable";
            let path = set_dashboard_enabled(state_dir, want)?;
            ui::out(&format!(
                "dashboard: {} (dashboard.enabled={want} in {})",
                if want { "enabled" } else { "disabled" },
                path.display()
            ));
            ui::out(if want {
                "  start it with: swarm serve"
            } else {
                "  a running dashboard keeps serving until: swarm serve stop"
            });
            return Ok(0);
        }
        "install-autostart" | "uninstall-autostart" => {
            let startup_dir = daemon::default_startup_dir();
            let shim = daemon::ensure_shim(state_dir, plugin_root)?;
            let state_env = crate::paths::state_env(state_dir);
            let node_exe = node::resolve(plugin_root, state_dir, &state_env)
                .unwrap_or_else(|| PathBuf::from("node"));
            let Some(dir) = startup_dir else {
                ui::out(&format!(
                    "no Startup folder on this platform — add \"{}\" \"{}\" bin/swarm.mjs serve --daemon to your login items by hand",
                    node_exe.display(),
                    shim.display()
                ));
                return Ok(0);
            };
            if verb == "install-autostart" {
                let (lp, changed) = daemon::install_autostart(
                    &dir,
                    &node_exe,
                    &shim,
                    &["bin/swarm.mjs", "serve", "--daemon"],
                )?;
                ui::out(&format!(
                    "autostart: {} → {}",
                    if changed { "installed" } else { "already installed" },
                    lp.display()
                ));
            } else {
                let (_, removed) = daemon::uninstall_autostart(&dir)?;
                ui::out(&format!(
                    "autostart: {}",
                    if removed { "removed" } else { "was not installed" }
                ));
            }
            return Ok(0);
        }
        "doctor" => {
            return crate::cli::forward(plugin_root, state_dir, argv);
        }
        "start" | "restart" => {}
        _ => {
            usage::print_usage();
            return Ok(1);
        }
    }

    if dash.get("enabled").and_then(Value::as_bool) == Some(false) {
        ui::out("dashboard: disabled (dashboard.enabled=false in ~/.swarm/config.json)");
        let tray_on = dash.get("tray").and_then(Value::as_bool).unwrap_or(true);
        if let Err(e) = tray::launch_tray(state_dir, plugin_root, port, &shim_path, tray_on, true) {
            ui::err(&format!("dashboard: {e}"));
        }
        return Ok(0);
    }

    let own_pid = std::process::id();
    let running = daemon::read_pid(state_dir);
    let alive_running = running.as_ref().is_some_and(|r| process::is_alive(r.pid));
    let takeover = running
        .as_ref()
        .is_some_and(|r| r.pid != 0 && r.pid != own_pid && alive_running && daemon::is_stale(Some(r), installed_ver));

    if verb != "restart" && daemon::blocks_start(running.as_ref(), installed_ver, own_pid, alive_running) {
        let r = running.unwrap();
        ui::out(&format!("dashboard: already running (pid {})", r.pid));
        for u in net::url_lines(r.port.unwrap_or(port), r.scheme.as_deref().unwrap_or("http"), None, None) {
            ui::out(&format!("  {u}"));
        }
        return Ok(0);
    }
    if takeover {
        let r = running.as_ref().unwrap();
        ui::out(&format!(
            "dashboard: taking over from stale pid {} (running {} → installed {})",
            r.pid,
            r.version.as_deref().unwrap_or("unknown"),
            installed_ver.unwrap_or("unknown")
        ));
    }

    let spawn_detached_serve = |is_takeover: bool| -> Result<u32, Error> {
        let _ = daemon::ensure_shim(state_dir, plugin_root);
        let exe = env::current_exe()?;
        let args = vec![
            OsString::from("--plugin-root"),
            plugin_root.as_os_str().to_os_string(),
            OsString::from("--state-dir"),
            state_dir.as_os_str().to_os_string(),
            OsString::from("serve"),
        ];
        let log_path = state_dir.join("dashboard-stdio.log");
        let pid = process::spawn_detached(
            exe.as_os_str(),
            &args,
            &[("SWARM_HOME".to_string(), state_dir.to_string_lossy().into_owned())],
            Some(&log_path),
        )?;
        if !is_takeover {
            let _ = daemon::write_pid(
                state_dir,
                &PidRecord {
                    pid,
                    port: Some(port),
                    scheme: Some(cfg_scheme.to_string()),
                    install_path: installed.as_ref().map(|(p, _)| p.to_string_lossy().into_owned()),
                    version: installed_ver.map(str::to_string),
                    started_ms: Some(now_ms()),
                    listening: Some(false),
                },
            );
        }
        print_tls_hints(cfg_scheme, port, state_dir);
        let tray_on = dash.get("tray").and_then(Value::as_bool).unwrap_or(true);
        if let Err(e) = tray::launch_tray(state_dir, plugin_root, port, &shim_path, tray_on, false) {
            ui::err(&format!("dashboard: {e}"));
        }
        Ok(pid)
    };

    if verb == "restart" {
        let prev = daemon::read_pid(state_dir);
        let was_alive = prev.as_ref().is_some_and(|r| r.pid != 0 && process::is_alive(r.pid));
        if was_alive {
            let pid = prev.as_ref().unwrap().pid;
            if !process::terminate(pid) {
                ui::err(&format!("dashboard: could not stop pid {pid}"));
                return Ok(1);
            }
            if !process::wait_for_exit(pid, Duration::from_secs(10)) {
                ui::err(&format!(
                    "dashboard: restart aborted — the old daemon did not exit — it is still serving (pid {pid}); nothing was stopped or started"
                ));
                return Ok(1);
            }
            ui::out(&format!("dashboard: stopped pid {pid}"));
        } else {
            ui::out("dashboard: not running — starting");
        }
        daemon::clear_pid(state_dir);
        let child_pid = spawn_detached_serve(false)?;
        match daemon::wait_for_daemon(state_dir, None, Some(child_pid), true, false, Duration::from_secs(15)) {
            Ok(rec) => {
                ui::out(&format!(
                    "dashboard: restarted pid {} (version {})",
                    rec.pid,
                    rec.version.as_deref().unwrap_or("unknown")
                ));
                for u in net::url_lines(rec.port.unwrap_or(port), rec.scheme.as_deref().unwrap_or("http"), None, None) {
                    ui::out(&format!("  {u}"));
                }
                return Ok(0);
            }
            Err(reason) => {
                ui::err(&format!("dashboard: restart failed — {reason}"));
                return Ok(1);
            }
        }
    }

    if rest.iter().any(|a| a == "--daemon") {
        let child_pid = spawn_detached_serve(takeover)?;
        let exclude = if takeover { running.as_ref().map(|r| r.pid) } else { None };
        match daemon::wait_for_daemon(state_dir, exclude, Some(child_pid), true, takeover, Duration::from_secs(15)) {
            Ok(rec) => {
                ui::out(&format!(
                    "dashboard: started pid {} (port {})",
                    rec.pid,
                    rec.port.unwrap_or(port)
                ));
                for u in net::url_lines(rec.port.unwrap_or(port), rec.scheme.as_deref().unwrap_or("http"), None, None) {
                    ui::out(&format!("  {u}"));
                }
                return Ok(0);
            }
            Err(reason) => {
                ui::err(&format!(
                    "dashboard: start failed — {reason} (events: {})",
                    state_dir.join("dashboard.log").display()
                ));
                return Ok(1);
            }
        }
    }

    // Foreground server mode.
    let dlog = DaemonLog::new(state_dir);
    let model = ModelHost::start(plugin_root.to_path_buf(), state_dir.to_path_buf(), dlog.clone());
    let (tls_cfg, ca_cert_pem) = if cfg_scheme == "https" {
        let names = net::lan_names(None, None);
        match model.call("ensure_tls", json!({ "names": names })) {
            Ok(v) => {
                let cert = v.get("cert").and_then(Value::as_str).unwrap_or("");
                let key = v.get("key").and_then(Value::as_str).unwrap_or("");
                let ca = v.get("caCertPem").and_then(Value::as_str).map(str::to_string);
                match http::build_tls_config(cert, key) {
                    Ok(cfg) => (Some(cfg), ca),
                    Err(e) => {
                        dlog.log("tls-error", json!({ "err": e }));
                        return Err(Error::new(format!("TLS failed: {e}")));
                    }
                }
            }
            Err(e) => {
                dlog.log("tls-error", json!({ "err": e }));
                return Err(Error::new(format!("TLS failed: {e}")));
            }
        }
    } else {
        (None, None)
    };

    let prev_record = daemon::read_pid(state_dir);
    let my_record = PidRecord {
        pid: own_pid,
        port: Some(port),
        scheme: Some(cfg_scheme.to_string()),
        install_path: installed.as_ref().map(|(p, _)| p.to_string_lossy().into_owned()),
        version: installed_ver.map(str::to_string),
        started_ms: Some(now_ms()),
        listening: Some(false),
    };
    let _ = daemon::write_pid(state_dir, &my_record);

    let route_cfg = RouteConfig {
        token: dash.get("token").and_then(Value::as_str).map(str::to_string),
        ca_cert_pem,
        finished_per_project: dash
            .get("finishedPerProject")
            .and_then(Value::as_u64)
            .unwrap_or(10) as usize,
        clock_ms: dash.get("clockMs").and_then(Value::as_u64).unwrap_or(1000),
        ui_poll_ms: dash.get("uiPollMs").and_then(Value::as_u64).unwrap_or(5000),
        usage_poll_ms: dash.get("usagePollMs").and_then(Value::as_u64).unwrap_or(60000),
        stats_poll_ms: dash.get("statsPollMs").and_then(Value::as_u64).unwrap_or(300000),
        grading: cfg
            .get("grading")
            .and_then(|g| g.get("enabled"))
            .and_then(Value::as_bool)
            == Some(true),
        money: cfg
            .get("display")
            .and_then(|d| d.get("money"))
            .and_then(Value::as_bool)
            == Some(true),
    };

    let running_srv = match server::start_server(
        ServerOptions {
            bind: bind.clone(),
            port,
            state_dir: state_dir.to_path_buf(),
            route_cfg,
            tls: tls_cfg,
            dlog: dlog.clone(),
        },
        model,
    ) {
        Ok(s) => s,
        Err(e) => {
            let current = daemon::read_pid(state_dir);
            match daemon::bind_failure_record_action(
                current.as_ref(),
                prev_record.as_ref(),
                own_pid,
                process::is_alive,
            ) {
                BindFailureAction::Restore(rec) => {
                    let _ = daemon::write_pid(state_dir, &rec);
                }
                BindFailureAction::Clear => daemon::clear_pid(state_dir),
                BindFailureAction::Leave => {}
            }
            return Err(Error::new(format!("dashboard: bind {bind}:{port} failed: {e}")));
        }
    };

    let bound_port = running_srv.port;
    let mut live_rec = my_record;
    live_rec.port = Some(bound_port);
    live_rec.listening = Some(true);
    let _ = daemon::write_pid(state_dir, &live_rec);

    ui::out(&format!(
        "dashboard: serving ~/.swarm/runs on port {bound_port}"
    ));
    for u in net::url_lines(bound_port, cfg_scheme, None, None) {
        ui::out(&format!("  {u}"));
    }
    print_tls_hints(cfg_scheme, bound_port, state_dir);
    ui::out(&format!("  firewall: {}", net::firewall_hint(bound_port)));

    running_srv.join();
    Ok(0)
}
