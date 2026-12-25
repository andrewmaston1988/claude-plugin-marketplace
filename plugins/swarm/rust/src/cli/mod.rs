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
pub mod runs_dir;
pub mod scores;
pub mod service;
pub mod status;
pub mod statusline;
pub mod stop;
pub mod template;
pub mod usage;
pub mod usage_cmd;
pub mod usage_codex;
pub mod usage_live;
pub mod usage_providers;
pub mod wait;

use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::error::Error;
use crate::manifest::read_manifest_json;
use crate::registry::resolve_ref;
use crate::ui;
use crate::wsl::exec::HOST_CHECKED_ENV;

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
    NativeRunsDir,
    NativeTemplate,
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
        "runs-dir" => Some(Route::NativeRunsDir),
        "template" => Some(Route::NativeTemplate),
        _ => None,
    }
}

pub(crate) fn has_mirror_mark(dir: &Path) -> bool {
    dir.join(".wsl-mirror.json").exists() || dir.join("wsl.json").exists()
}

/// Ubuntu has no templates of its own, so the name is checked here, before the run is handed over;
/// the service there sets `HOST_CHECKED_ENV`.
fn check_template(cmd: &str, argv: &[OsString], state_dir: &Path) -> Result<(), Error> {
    if !matches!(cmd, "run" | "validate") || std::env::var_os(HOST_CHECKED_ENV).is_some() {
        return Ok(());
    }
    let Some(manifest) = argv.get(1).and_then(|a| a.to_str()) else {
        return Ok(());
    };
    let cwd = std::env::current_dir()?;
    // An unreadable manifest is the command's own to report.
    let Ok(found) = resolve_ref(manifest, &cwd, state_dir) else {
        return Ok(());
    };
    match read_manifest_json(&found.path) {
        Ok(raw) => crate::template::refuse_unknown(&raw, state_dir),
        Err(_) => Ok(()),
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
    if let Err(e) = check_template(cmd, &argv, &state_dir) {
        ui::err(&format!("swarm: {}", e.message));
        return e.code;
    }
    if let Some(code) = crate::wsl::forward::try_wsl_forward(cmd, &argv, &plugin_root, &state_dir) {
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
        Route::NativeRunsDir => {
            crate::trace_impl("rust", "runs-dir");
            runs_dir::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeTemplate => {
            crate::trace_impl("rust", "template");
            template::run(&argv, &state_dir)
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
    use crate::wsl::forward::{
        build_wsl_forward_request, named_run_dir, should_skip_wsl_forward,
    };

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
