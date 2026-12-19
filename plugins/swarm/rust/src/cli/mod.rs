pub mod compact;
pub mod config;
pub mod cost;
pub mod cursor_usage;
pub mod grade;
pub mod install;
pub mod list;
pub mod mcp;
pub mod models;
pub mod ollama_usage;
pub mod perf;
pub mod plugins;
pub mod prune;
pub mod quota;
pub mod report;
pub mod resolve;
pub mod run;
pub mod scores;
pub mod status;
pub mod statusline;
pub mod stop;
pub mod usage;
pub mod usage_report;
pub mod wait;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::error::Error;
use crate::node;
use crate::paths;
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
    NativeUsage,
    NativeQuota,
    NativeOllamaUsage,
    NativeCursorUsage,
    NativeCost,
    NativeRefreshPrices,
    NativeScores,
    NativePerf,
    NativeGrade,
    NativePrune,
    NativeStop,
    NativeCompact,
    NativeMcp,
    NativePlugins,
    NativeConfig,
    Forward,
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
        "usage" => Some(Route::NativeUsage),
        "quota" => Some(Route::NativeQuota),
        "ollama-usage" => Some(Route::NativeOllamaUsage),
        "cursor-usage" => Some(Route::NativeCursorUsage),
        "cost" => Some(Route::NativeCost),
        "refresh-prices" => Some(Route::NativeRefreshPrices),
        "scores" => Some(Route::NativeScores),
        "perf" => Some(Route::NativePerf),
        "grade" => Some(Route::NativeGrade),
        "prune" => Some(Route::NativePrune),
        "stop" => Some(Route::NativeStop),
        "compact" => Some(Route::NativeCompact),
        "mcp" => Some(Route::NativeMcp),
        "plugins" => Some(Route::NativePlugins),
        "config" => Some(Route::NativeConfig),
        "migrate-home" | "service" => Some(Route::Forward),
        _ => None,
    }
}

#[cfg(windows)]
fn forward_windows(mut command: Command) -> Result<i32, Error> {
    use std::io::{self, IsTerminal, Read, Write};
    use std::process::Stdio;
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    if io::stdout().is_terminal() && io::stderr().is_terminal() {
        let status = command.status()?;
        return Ok(status.code().unwrap_or(1));
    }

    // Clear HANDLE_FLAG_INHERIT on our own stdout/stderr pipes before spawning
    // `node`, so a detached grandchild (e.g. `serve restart`) cannot inherit the
    // caller's pipe handles and pin EOF open after `swarm.exe` exits.
    unsafe extern "system" {
        fn GetStdHandle(n_std_handle: u32) -> *mut core::ffi::c_void;
        fn SetHandleInformation(h: *mut core::ffi::c_void, dw_mask: u32, dw_flags: u32) -> i32;
    }
    const STD_OUTPUT_HANDLE: u32 = (-11i32) as u32;
    const STD_ERROR_HANDLE: u32 = (-12i32) as u32;
    const HANDLE_FLAG_INHERIT: u32 = 1;
    unsafe {
        SetHandleInformation(GetStdHandle(STD_OUTPUT_HANDLE), HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(GetStdHandle(STD_ERROR_HANDLE), HANDLE_FLAG_INHERIT, 0);
    }

    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn()?;
    let mut child_out = child.stdout.take();
    let mut child_err = child.stderr.take();

    let (tx_out, rx_out) = mpsc::channel();
    let (tx_err, rx_err) = mpsc::channel();

    if let Some(mut reader) = child_out.take() {
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut out = io::stdout();
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = out.write_all(&buf[..n]);
                let _ = out.flush();
            }
            let _ = tx_out.send(());
        });
    } else {
        let _ = tx_out.send(());
    }

    if let Some(mut reader) = child_err.take() {
        thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut err = io::stderr();
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = err.write_all(&buf[..n]);
                let _ = err.flush();
            }
            let _ = tx_err.send(());
        });
    } else {
        let _ = tx_err.send(());
    }

    let status = child.wait()?;
    // Bound post-exit drain: a detached grandchild (e.g. `serve restart` daemon)
    // may still hold the inner pipe open; waiting briefly flushes buffered output
    // without blocking the caller's EOF indefinitely.
    let _ = rx_out.recv_timeout(Duration::from_millis(50));
    let _ = rx_err.recv_timeout(Duration::from_millis(50));
    Ok(status.code().unwrap_or(1))
}

pub(crate) fn forward(plugin_root: &Path, state_dir: &Path, argv: &[OsString]) -> Result<i32, Error> {
    let state_env = paths::state_env(state_dir);
    let Some(node_bin) = node::resolve(plugin_root, state_dir, &state_env) else {
        ui::err(crate::NODE_REQUIRED);
        return Ok(1);
    };
    let target = paths::normalize(&plugin_root.join("scripts/swarm.mjs"))?;
    let mut command = Command::new(node_bin);
    command
        .arg(target)
        .args(argv)
        .env("SWARM_HOME", state_env);

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        return Err(Error::from(command.exec()));
    }

    #[cfg(windows)]
    {
        forward_windows(command)
    }
}

fn is_wsl_routed(plugin_root: &Path, state_dir: &Path) -> bool {
    let cfg_override = std::env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let configured_distro = crate::config::load(plugin_root, state_dir, cfg_override.as_deref())
        .ok()
        .and_then(|c| {
            c.get("wsl")
                .and_then(|w| w.get("distro"))
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });
    if configured_distro.is_none() {
        return false;
    }
    if cfg!(windows) {
        return true;
    }
    cfg!(target_os = "linux")
        && std::env::var("WSL_DISTRO_NAME")
            .ok()
            .is_some_and(|s| !s.is_empty())
}

fn target_is_wsl_run(argv: &[OsString]) -> bool {
    let Some(target) = argv
        .iter()
        .skip(1)
        .filter_map(|a| a.to_str())
        .find(|s| !s.starts_with("--"))
    else {
        return false;
    };
    Path::new(target).join("wsl.json").exists()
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
            if is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", if has_confirm { "run:dispatch" } else { "run:preview" });
                forward(&plugin_root, &state_dir, &argv)
            } else if has_confirm {
                crate::trace_impl("rust", "run:dispatch");
                run::run_dispatch(&argv, &plugin_root, &state_dir)
            } else {
                crate::trace_impl("rust", "run:preview");
                run::run_preview(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeAsk => {
            if is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", "ask");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "ask");
                run::run_ask(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeValidate => {
            crate::trace_impl("rust", "validate");
            run::run_validate(&argv, &plugin_root, &state_dir)
        }
        Route::NativeStatus => {
            if target_is_wsl_run(&argv) && is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", "status");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "status");
                status::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeWait => {
            if target_is_wsl_run(&argv) && is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", "wait");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "wait");
                wait::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeReport => {
            if target_is_wsl_run(&argv) && is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", "report");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "report");
                report::run(&argv)
            }
        }
        Route::NativeModels => {
            crate::trace_impl("rust", "models");
            models::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeUsage => {
            if argv.iter().any(|a| a == "--refresh" || a == "--cookie") {
                crate::trace_impl("node", "usage");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "usage");
                usage_report::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeQuota => {
            if argv.iter().any(|a| a == "--refresh") {
                crate::trace_impl("node", "quota");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "quota");
                quota::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeOllamaUsage => {
            if argv.iter().any(|a| a == "--refresh" || a == "--cookie") {
                crate::trace_impl("node", "ollama-usage");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "ollama-usage");
                ollama_usage::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeCursorUsage => {
            if argv.iter().any(|a| a == "--refresh" || a == "--cookie") {
                crate::trace_impl("node", "cursor-usage");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "cursor-usage");
                cursor_usage::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeCost => {
            crate::trace_impl("rust", "cost");
            cost::run(&argv, &plugin_root, &state_dir)
        }
        Route::NativeRefreshPrices => {
            if argv.iter().any(|a| a == "--dry-run") {
                crate::trace_impl("rust", "refresh-prices");
                cost::run_refresh_prices(&argv, &plugin_root, &state_dir)
            } else {
                crate::trace_impl("node", "refresh-prices");
                forward(&plugin_root, &state_dir, &argv)
            }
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
            if target_is_wsl_run(&argv) && is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", "prune");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "prune");
                prune::run(&argv, &plugin_root, &state_dir)
            }
        }
        Route::NativeStop => {
            if target_is_wsl_run(&argv) && is_wsl_routed(&plugin_root, &state_dir) {
                crate::trace_impl("node", "stop");
                forward(&plugin_root, &state_dir, &argv)
            } else {
                crate::trace_impl("rust", "stop");
                stop::run(&argv, &plugin_root, &state_dir)
            }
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
        Route::Forward => {
            crate::trace_impl("node", cmd);
            forward(&plugin_root, &state_dir, &argv)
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
