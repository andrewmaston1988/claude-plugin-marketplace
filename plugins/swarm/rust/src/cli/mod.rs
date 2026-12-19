pub mod install;
pub mod list;
pub mod resolve;
pub mod run;
pub mod statusline;
pub mod usage;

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
        "models"
        | "validate"
        | "status"
        | "wait"
        | "stop"
        | "prune"
        | "migrate-home"
        | "compact"
        | "mcp"
        | "plugins"
        | "report"
        | "quota"
        | "usage"
        | "ollama-usage"
        | "cursor-usage"
        | "grade"
        | "perf"
        | "scores"
        | "cost"
        | "refresh-prices"
        | "service"
        | "config" => Some(Route::Forward),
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
    // Match `src/wsl/route.mjs:shouldForward`:
    // - Windows with wsl.distro configured -> forward to WSL router.
    // - Linux with WSL_DISTRO_NAME set -> forward (matching distro routes to service;
    //   mismatched distro raises the canonical mismatch refusal).
    // - Plain Linux (no WSL_DISTRO_NAME) and macOS -> run natively.
    if cfg!(windows) {
        return true;
    }
    cfg!(target_os = "linux")
        && std::env::var("WSL_DISTRO_NAME")
            .ok()
            .is_some_and(|s| !s.is_empty())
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
            let wsl_routed = is_wsl_routed(&plugin_root, &state_dir);
            if wsl_routed {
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
