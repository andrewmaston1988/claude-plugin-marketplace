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

pub fn run(argv: Vec<OsString>, plugin_root: PathBuf, state_dir: PathBuf) -> i32 {
    let Some(cmd) = argv.first().and_then(|s| s.to_str()) else {
        usage::print_usage();
        return 1;
    };
    let Some(route) = route_for(cmd) else {
        usage::print_usage();
        return 1;
    };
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
