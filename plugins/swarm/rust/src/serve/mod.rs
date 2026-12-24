pub mod api_types;
pub mod api_types_analytics;
pub mod assets;
pub mod daemon;
pub mod doctor;
pub mod estate;
pub mod grouping;
pub mod log;
pub mod model;
pub mod perf_views;
pub mod routes;
pub mod routes_perf;
pub mod server;
pub mod tls;
pub mod tray;

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use crate::cli::usage;
use crate::config;
use crate::error::Error;
use crate::flags::get_flag;
use crate::http;
use crate::markers::now_ms;
use crate::net;
use crate::process;
use crate::serve::daemon::{
    BindFailureAction, PidRecord, config_file_path, installed_version, print_tls_hints, print_urls,
    set_dashboard_enabled,
};
use crate::serve::log::DaemonLog;
use crate::serve::model::ModelHost;
use crate::serve::routes::RouteConfig;
use crate::serve::server::ServerOptions;
use crate::ui;

pub fn serve_clock_override() -> Option<i64> {
    env::var("SWARM_SERVE_NOW_MS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
}

pub fn serve_now_ms() -> i64 {
    serve_clock_override().unwrap_or_else(now_ms)
}

use crate::cost::cloud_suffix_of;

fn load_merged_config(plugin_root: &Path, state_dir: &Path) -> Value {
    let user_path = config_file_path(state_dir);
    config::load(plugin_root, state_dir, Some(&user_path)).unwrap_or_else(|_| json!({}))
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
    let self_exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("swarm"));
    let user_home = crate::paths::home().unwrap_or_else(|_| state_dir.to_path_buf());
    let resolver_name = if cfg!(windows) { "swarm-resolver.exe" } else { "swarm-resolver" };
    let resolver_exe = user_home.join(".local").join("bin").join(resolver_name);
    let autostart_exe = if resolver_exe.exists() { &resolver_exe } else { &self_exe };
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
                autostart_exe,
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
            if verb == "uninstall-autostart" {
                let Some(dir) = startup_dir else {
                    ui::out("autostart: no Startup folder on this platform");
                    return Ok(0);
                };
                let (_, removed) = daemon::uninstall_autostart(&dir)?;
                ui::out(&format!(
                    "autostart: {}",
                    if removed { "removed" } else { "was not installed" }
                ));
                return Ok(0);
            }
            if !resolver_exe.exists() {
                if let Some(parent) = resolver_exe.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                crate::fsx::copy_binary_atomic(&self_exe, &resolver_exe)?;
            }
            let Some(dir) = startup_dir else {
                ui::out(&format!(
                    "no Startup folder on this platform — add \"{}\" bin/swarm serve --daemon to your login items by hand",
                    resolver_exe.display()
                ));
                return Ok(0);
            };
            let (lp, changed) = daemon::install_autostart(
                &dir,
                &resolver_exe,
                &["bin/swarm", "serve", "--daemon"],
            )?;
            ui::out(&format!(
                "autostart: {} → {}",
                if changed { "installed" } else { "already installed" },
                lp.display()
            ));
            return Ok(0);
        }
        "doctor" => {
            return Ok(doctor::run_doctor(
                plugin_root,
                state_dir,
                installed_ver,
                port,
                &bind,
                autostart_exe,
            ));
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
        if let Err(e) = tray::launch_tray(state_dir, plugin_root, port, tray_on, true) {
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
        print_urls(r.port.unwrap_or(port), r.scheme.as_deref().unwrap_or("http"));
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
        let exe = env::current_exe()?;
        let mut args = vec![
            OsString::from("--plugin-root"),
            plugin_root.as_os_str().to_os_string(),
            OsString::from("--state-dir"),
            state_dir.as_os_str().to_os_string(),
            OsString::from("serve"),
        ];
        // The child reads the config itself, so only what this command overrode is passed on.
        for name in ["port", "bind"] {
            if let Some(value) = get_flag(name, &rest) {
                args.extend([OsString::from(format!("--{name}")), OsString::from(value)]);
            }
        }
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
        if let Err(e) = tray::launch_tray(state_dir, plugin_root, port, tray_on, false) {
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
                print_urls(rec.port.unwrap_or(port), rec.scheme.as_deref().unwrap_or("http"));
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
                print_urls(rec.port.unwrap_or(port), rec.scheme.as_deref().unwrap_or("http"));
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
        let res = tls::ensure_tls(state_dir, &names, serve_now_ms(), &tls::permitted, false)
            .and_then(|v| http::build_tls_config(&v.cert, &v.key).map(|c| (c, v.ca_cert_pem)));
        match res {
            Ok((cfg, ca)) => (Some(cfg), Some(ca)),
            Err(e) => {
                dlog.log("tls-error", json!({ "msg": e }));
                model.close();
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

    let test_crash = env::var("NODE_TEST_CONTEXT")
        .ok()
        .filter(|s| !s.is_empty())
        .and_then(|_| env::var("SWARM_SERVE_TEST_CRASH").ok());
    if test_crash.as_deref() == Some("before-listen") {
        dlog.log("crash", json!({ "msg": "SWARM_SERVE_TEST_CRASH: before-listen" }));
        model.close();
        return Ok(1);
    }

    let quiet_warn_ms = cfg
        .get("quietWarnSecs")
        .and_then(Value::as_i64)
        .unwrap_or(60)
        * 1000;
    let heartbeat_ms = (cfg
        .get("heartbeatSecs")
        .and_then(Value::as_i64)
        .unwrap_or(15)
        * 1000)
        .max(50);
    let poll_ms = dash
        .get("livenessPollMs")
        .and_then(Value::as_u64)
        .unwrap_or(10_000);
    let cloud_suffix = cloud_suffix_of(&cfg);

    let route_cfg = RouteConfig {
        state_dir: state_dir.to_path_buf(),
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
        quiet_warn_ms,
        heartbeat_ms,
        cloud_suffix,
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
            poll_ms,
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

    if test_crash.as_deref() == Some("after-listen") {
        dlog.log("crash", json!({ "msg": "SWARM_SERVE_TEST_CRASH: after-listen" }));
        std::process::exit(1);
    }

    dlog.log(
        "serve",
        json!({
            "msg": format!("listening on {bind}:{bound_port}"),
            "pid": own_pid,
            "version": installed_ver,
        }),
    );

    ui::out(&format!(
        "dashboard: serving ~/.swarm/runs on port {bound_port}"
    ));
    print_urls(bound_port, cfg_scheme);
    print_tls_hints(cfg_scheme, bound_port, state_dir);
    ui::out(&format!("  firewall: {}", net::firewall_hint(bound_port)));

    running_srv.join();
    Ok(0)
}
