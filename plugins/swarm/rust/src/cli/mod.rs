pub mod compact;
pub mod config;
pub mod cost;
pub mod grade;
pub mod install;
pub mod list;
pub mod mcp;
pub mod migrate_home;
pub mod models;
pub mod perf;
pub mod plugins;
pub mod prune;
pub mod refresh_prices;
pub mod report;
pub mod resolve;
pub mod run;
pub mod scores;
pub mod service;
pub mod status;
pub mod statusline;
pub mod stop;
pub mod usage;
pub mod usage_cmd;
pub mod usage_live;
pub mod usage_providers;
pub mod wait;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::ui;

enum Route {
    NativeList,
    NativeInstall,
    NativeStatusline,
    NativeServe,
    NativeRun,
    NativeAsk,
    NativeValidate,
    NativeStatus,
    NativeWait,
    NativeReport,
    NativeModels,
    NativeCost,
    NativeScores,
    NativePerf,
    NativeGrade,
    NativePrune,
    NativeStop,
    NativeCompact,
    NativeMcp,
    NativePlugins,
    NativeConfig,
    NativeService,
    NativeUsage,
    NativeQuota,
    NativeOllamaUsage,
    NativeCursorUsage,
    NativeRefreshPrices,
    NativeMigrateHome,
}

fn route_for(cmd: &str) -> Option<Route> {
    match cmd {
        "list" => Some(Route::NativeList),
        "install" => Some(Route::NativeInstall),
        "statusline" => Some(Route::NativeStatusline),
        "serve" => Some(Route::NativeServe),
        "run" => Some(Route::NativeRun),
        "ask" => Some(Route::NativeAsk),
        "validate" => Some(Route::NativeValidate),
        "status" => Some(Route::NativeStatus),
        "wait" => Some(Route::NativeWait),
        "report" => Some(Route::NativeReport),
        "models" => Some(Route::NativeModels),
        "cost" => Some(Route::NativeCost),
        "scores" => Some(Route::NativeScores),
        "perf" => Some(Route::NativePerf),
        "grade" => Some(Route::NativeGrade),
        "prune" => Some(Route::NativePrune),
        "stop" => Some(Route::NativeStop),
        "compact" => Some(Route::NativeCompact),
        "mcp" => Some(Route::NativeMcp),
        "plugins" => Some(Route::NativePlugins),
        "config" => Some(Route::NativeConfig),
        "service" => Some(Route::NativeService),
        "usage" => Some(Route::NativeUsage),
        "quota" => Some(Route::NativeQuota),
        "ollama-usage" => Some(Route::NativeOllamaUsage),
        "cursor-usage" => Some(Route::NativeCursorUsage),
        "refresh-prices" => Some(Route::NativeRefreshPrices),
        "migrate-home" => Some(Route::NativeMigrateHome),
        _ => None,
    }
}

pub(crate) fn has_mirror_mark(dir: &Path) -> bool {
    dir.join(".wsl-mirror.json").exists() || dir.join("wsl.json").exists()
}

fn is_win_path_arg(arg: &str) -> bool {
    let b = arg.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || arg.starts_with("\\\\")
}

pub(crate) fn build_wsl_forward_request(
    cmd: &str,
    rest: &[String],
    win_cwd: &str,
    cfg: &serde_json::Value,
) -> serde_json::Value {
    let wsl_cwd = crate::wsl::paths::win_to_wsl(win_cwd, "/mnt");
    let mut path_map: Vec<[String; 2]> = Vec::new();
    if !win_cwd.is_empty() && wsl_cwd != win_cwd {
        path_map.push([win_cwd.to_string(), wsl_cwd.clone()]);
    }
    for arg in rest {
        if is_win_path_arg(arg) {
            let mapped = crate::wsl::paths::win_to_wsl(arg, "/mnt");
            if mapped != *arg && !path_map.iter().any(|[from, _]| from.eq_ignore_ascii_case(arg)) {
                path_map.push([arg.clone(), mapped]);
            }
        }
    }
    let mut req = serde_json::json!({
        "cmd": cmd,
        "argv": rest,
        "cwd": wsl_cwd,
        "config": cfg,
    });
    if !path_map.is_empty() {
        req["pathMap"] = serde_json::json!(path_map);
    }
    req
}

pub(crate) fn should_skip_wsl_forward(cmd: &str, rest: &[String]) -> bool {
    matches!(cmd, "mcp" | "plugins") && rest.first().map(String::as_str) == Some("set")
}

pub(crate) fn named_run_dir(cmd: &str, rest: &[String], cwd: &Path) -> Option<PathBuf> {
    let raw = match cmd {
        "wait" | "prune" | "ask" => rest.iter().find(|a| !a.starts_with('-'))?,
        "run" => {
            let manifest_arg = rest.iter().find(|a| !a.starts_with('-'))?;
            let mpath = if Path::new(manifest_arg).is_absolute() {
                PathBuf::from(manifest_arg)
            } else {
                cwd.join(manifest_arg)
            };
            let doc = crate::fsx::read_json(&mpath)?;
            let dir = doc.get("resultsDir").and_then(serde_json::Value::as_str)?;
            return Some(if Path::new(dir).is_absolute() {
                PathBuf::from(dir)
            } else {
                cwd.join(dir)
            });
        }
        _ => return None,
    };
    Some(if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        cwd.join(raw)
    })
}

fn try_wsl_forward(
    cmd: &str,
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Option<i32> {
    if !cfg!(windows) {
        return None;
    }
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if should_skip_wsl_forward(cmd, &rest) {
        return None;
    }
    let cfg_override = std::env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = crate::config::load(plugin_root, state_dir, cfg_override.as_deref()).ok()?;
    let settings = crate::config::wsl_settings(&cfg)?;
    let cwd_path = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let manifest_host = match crate::wsl::route::read_manifest_host(cmd, &rest, &cwd_path, state_dir) {
        Ok(h) => h,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    };
    let empty_env = std::collections::HashMap::new();
    match crate::wsl::route::should_forward(cmd, &cfg, "win32", &empty_env, manifest_host.as_deref()) {
        Ok(true) => {}
        Ok(false) => return None,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    }
    if let Some(abs) = named_run_dir(cmd, &rest, &cwd_path) {
        let aff = crate::wsl::route::affinity_for(&abs, manifest_host.as_deref());
        if let Some(refusal) = aff.refusal {
            ui::err(&format!("swarm: {refusal}"));
            return Some(1);
        }
        if aff.route == Some("local") {
            return None;
        }
    }
    crate::trace_impl("rust", &format!("wsl-forward:{cmd}"));
    let token = match crate::wsl::distro::read_token(state_dir, false) {
        Ok(Some(t)) if !t.is_empty() => t,
        Ok(_) => {
            ui::err("swarm: WSL service token missing — run `swarm service install`");
            return Some(1);
        }
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    };
    let base = crate::wsl::client::service_base_url(settings.port);
    let win_cwd = cwd_path.to_string_lossy().into_owned();
    let req = build_wsl_forward_request(cmd, &rest, &win_cwd, &cfg);
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        ui::err("swarm: failed to start runtime for WSL forward");
        return Some(1);
    };
    let healthy = rt
        .block_on(crate::wsl::client::wait_for_health(
            &base,
            &token,
            std::time::Duration::from_secs(2),
        ))
        .is_ok();
    if !healthy {
        let _ = std::process::Command::new("wsl.exe")
            .args(["-d", &settings.distro, "--exec", "systemctl", "--user", "start", "swarm-service"])
            .status();
        if let Err(e) = rt.block_on(crate::wsl::client::wait_for_health(
            &base,
            &token,
            std::time::Duration::from_secs(crate::wsl::client::HEALTH_WAIT_SECS),
        )) {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    }
    let ka: Vec<OsString> = crate::wsl::client::keepalive_argv(&settings.distro)
        .into_iter()
        .map(OsString::from)
        .collect();
    let _ = crate::process::spawn_detached(std::ffi::OsStr::new("cmd.exe"), &ka, &[], None);
    let res = rt.block_on(crate::wsl::client::forward_exec(
        &base,
        &token,
        &req,
        |s| {
            println!("{s}");
        },
        |s| {
            eprintln!("{s}");
        },
    ));
    match res {
        Ok(code) => Some(code),
        Err(e) => {
            ui::err(&format!("swarm: WSL service forward failed: {e}"));
            Some(1)
        }
    }
}

pub fn run(argv: Vec<OsString>, plugin_root: PathBuf, state_dir: PathBuf) -> i32 {
    let Some(cmd) = argv.first().and_then(|s| s.to_str()) else {
        usage::print_usage();
        return 1;
    };
    let Some(route) = route_for(cmd) else {
        usage::print_usage();
        return 1;
    };
    if let Some(code) = try_wsl_forward(cmd, &argv, &plugin_root, &state_dir) {
        return code;
    }
    let result = match route {
        Route::NativeList => {
            crate::trace_impl("rust", "list");
            list::run(&state_dir)
        }
        Route::NativeInstall => {
            crate::trace_impl("rust", "install");
            install::run()
        }
        Route::NativeStatusline => {
            crate::trace_impl("rust", "statusline");
            statusline::run(&argv, &state_dir)
        }
        Route::NativeServe => {
            crate::trace_impl("rust", "serve");
            crate::serve::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeRun => {
            let has_confirm = argv.iter().any(|a| a == "--confirm");
            if has_confirm {
                crate::trace_impl("rust", "run:dispatch");
                run::run_dispatch(&argv, &plugin_root, &state_dir)
            } else {
                crate::trace_impl("rust", "run:preview");
                run::run_preview(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeAsk => {
            crate::trace_impl("rust", "ask");
            run::run_ask(&argv, &plugin_root, &state_dir)
        }
        Route::NativeValidate => {
            crate::trace_impl("rust", "validate");
            run::run_validate(&argv, &plugin_root, &state_dir)
        }
        Route::NativeStatus => {
            crate::trace_impl("rust", "status");
            status::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeWait => {
            crate::trace_impl("rust", "wait");
            wait::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeReport => {
            crate::trace_impl("rust", "report");
            report::run(&argv)
        }
        Route::NativeModels => {
            crate::trace_impl("rust", "models");
            models::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeCost => {
            crate::trace_impl("rust", "cost");
            cost::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeScores => {
            crate::trace_impl("rust", "scores");
            scores::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativePerf => {
            crate::trace_impl("rust", "perf");
            perf::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeGrade => {
            crate::trace_impl("rust", "grade");
            grade::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativePrune => {
            crate::trace_impl("rust", "prune");
            prune::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeStop => {
            crate::trace_impl("rust", "stop");
            stop::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeCompact => {
            crate::trace_impl("rust", "compact");
            compact::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeMcp => {
            crate::trace_impl("rust", "mcp");
            mcp::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativePlugins => {
            crate::trace_impl("rust", "plugins");
            plugins::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeConfig => {
            crate::trace_impl("rust", "config");
            config::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeService => {
            crate::trace_impl("rust", "service");
            service::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeUsage => {
            crate::trace_impl("rust", "usage");
            usage_cmd::run_usage(&argv, &plugin_root, &state_dir)
        }
        Route::NativeQuota => {
            crate::trace_impl("rust", "quota");
            usage_cmd::run_quota(&argv, &plugin_root, &state_dir)
        }
        Route::NativeOllamaUsage => {
            crate::trace_impl("rust", "ollama-usage");
            usage_cmd::run_ollama_usage(&argv, &plugin_root, &state_dir)
        }
        Route::NativeCursorUsage => {
            crate::trace_impl("rust", "cursor-usage");
            usage_cmd::run_cursor_usage(&argv, &plugin_root, &state_dir)
        }
        Route::NativeRefreshPrices => {
            crate::trace_impl("rust", "refresh-prices");
            refresh_prices::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeMigrateHome => {
            crate::trace_impl("rust", "migrate-home");
            migrate_home::run(&argv, &plugin_root, &state_dir)
        }
    };
    match result {
        Ok(code) => code,
        Err(e) => {
            ui::err(&format!("swarm: {}", e.message));
            e.code
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_wsl_forward_request_maps_windows_paths() {
        let req = build_wsl_forward_request(
            "run",
            &[r"C:\repo\plan.json".to_string(), "--confirm".to_string(), "abc".to_string()],
            r"C:\repo",
            &serde_json::json!({}),
        );
        assert_eq!(req["cwd"], "/mnt/c/repo");
        let pairs = req["pathMap"].as_array().unwrap();
        assert!(pairs.iter().any(|p| p[0] == r"C:\repo" && p[1] == "/mnt/c/repo"));
        assert!(pairs.iter().any(|p| p[0] == r"C:\repo\plan.json" && p[1] == "/mnt/c/repo/plan.json"));
    }

    #[test]
    fn mcp_and_plugins_set_bypass_wsl_forward() {
        assert!(should_skip_wsl_forward("mcp", &["set".into(), "foo".into()]));
        assert!(should_skip_wsl_forward("plugins", &["set".into(), "bar".into()]));
        assert!(!should_skip_wsl_forward("mcp", &["list".into()]));
        assert!(!should_skip_wsl_forward("run", &["set".into()]));
    }

    #[test]
    fn manifest_host_and_windows_started_affinity_stay_local() {
        let tmp = std::env::temp_dir().join(format!("swarm-route-test-{}", std::process::id()));
        let cwd = tmp.join("repo");
        let state = tmp.join("state");
        let run_dir = tmp.join("win-run");
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&state).unwrap();
        std::fs::create_dir_all(&run_dir).unwrap();
        std::fs::write(cwd.join("plan.json"), r#"{"host":"windows","tasks":[]}"#).unwrap();
        std::fs::write(run_dir.join("run.log"), "{}\n").unwrap();

        let host = crate::wsl::route::read_manifest_host("run", &["plan.json".into()], &cwd, &state).unwrap();
        assert_eq!(host.as_deref(), Some("windows"));
        let aff = crate::wsl::route::affinity_for(&run_dir, None);
        assert_eq!(aff.route, Some("local"));
        assert_eq!(
            named_run_dir("prune", &["--dry-run".into(), run_dir.to_string_lossy().into_owned()], &cwd),
            Some(run_dir.clone())
        );
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
