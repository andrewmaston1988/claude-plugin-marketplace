use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use crate::wsl::plugin_copy::has_executable_binary;
use crate::wsl::protocol::ExecFrame;

/// Spawn `<copy_dir>/bin/swarm <cmd> <argv...>` with translated environment and stream
/// stdout/stderr lines as NDJSON `ExecFrame`s, killing the child if `abort_rx` fires.
pub async fn run_engine_in_copy(
    copy_dir: &Path,
    cmd: &str,
    argv: &[String],
    cwd: &Path,
    env_pairs: &[(String, String)],
    emit: mpsc::UnboundedSender<ExecFrame>,
    mut abort_rx: oneshot::Receiver<()>,
) -> i32 {
    let bin = copy_dir.join("bin").join("swarm");
    if !has_executable_binary(copy_dir) {
        let _ = emit.send(ExecFrame::err(format!(
            "swarm: WSL plugin copy at {} has no executable bin/swarm yet — wait for the in-distro fetch or run swarm service install",
            copy_dir.display()
        )));
        return 1;
    }

    let mut command = Command::new(&bin);
    command
        .arg("--plugin-root")
        .arg(copy_dir)
        .arg(cmd)
        .args(argv)
        .current_dir(cwd)
        .env_remove("SWARM_CONFIRM_KEY")
        .env_remove("SWARM_CONFIRMED")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in env_pairs {
        command.env(k, v);
    }

    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = emit.send(ExecFrame::err(format!(
                "swarm: could not spawn {}: {e}",
                bin.display()
            )));
            return 1;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let tx_out = emit.clone();
    let out_task = tokio::spawn(async move {
        if let Some(s) = stdout {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx_out.send(ExecFrame::out(line)).is_err() {
                    break;
                }
            }
        }
    });
    let tx_err = emit.clone();
    let err_task = tokio::spawn(async move {
        if let Some(s) = stderr {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx_err.send(ExecFrame::err(line)).is_err() {
                    break;
                }
            }
        }
    });

    let code = tokio::select! {
        status = child.wait() => {
            match status {
                Ok(s) => s.code().unwrap_or(1),
                Err(_) => 1,
            }
        }
        _ = &mut abort_rx => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            130
        }
    };

    let _ = out_task.await;
    let _ = err_task.await;
    code
}

pub const ALLOWED_EXEC_CMDS: &[&str] = &[
    "run",
    "status",
    "wait",
    "report",
    "ask",
    "models",
    "quota",
    "usage",
    "prune",
    "stop",
    "mcp",
    "plugins",
    "validate",
    "migrate-home",
];

fn trusted_plugin_root(default_root: &Path, requested: Option<&str>) -> Result<PathBuf, String> {
    let Some(raw) = requested.filter(|s| !s.trim().is_empty()) else {
        return Ok(default_root.to_path_buf());
    };
    let req_path = PathBuf::from(raw);
    let canon_req = std::fs::canonicalize(&req_path)
        .map_err(|e| format!("invalid pluginRoot {raw}: {e}"))?;
    let parent_trust = default_root.parent().unwrap_or(default_root);
    let canon_trust = std::fs::canonicalize(parent_trust).unwrap_or_else(|_| parent_trust.to_path_buf());
    if !canon_req.starts_with(&canon_trust) {
        return Err(format!(
            "refusing untrusted pluginRoot outside {}",
            canon_trust.display()
        ));
    }
    Ok(canon_req)
}

/// Default in-process `/exec` handler wired into `ServiceConfig`.
/// Performs command allowlist validation, plugin-root trust check, path-map
/// argv translation, derived config staging, and confirm-token forwarding.
pub fn make_default_exec_handler(plugin_root: PathBuf, state_dir: PathBuf) -> crate::wsl::service::ExecHandler {
    std::sync::Arc::new(move |req: Value, emit, abort_rx| {
        let default_root = plugin_root.clone();
        let state = state_dir.clone();
        Box::pin(async move {
            let cmd = req
                .get("cmd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if cmd.is_empty() || !ALLOWED_EXEC_CMDS.contains(&cmd.as_str()) {
                let _ = emit.send(ExecFrame::err(&format!(
                    "swarm: exec refused unsupported command {cmd:?}"
                )));
                return 1;
            }
            let effective_root = match trusted_plugin_root(
                &default_root,
                req.get("pluginRoot").and_then(Value::as_str),
            ) {
                Ok(r) => r,
                Err(e) => {
                    let _ = emit.send(ExecFrame::err(&format!("swarm: {e}")));
                    return 1;
                }
            };
            let mut argv: Vec<String> = req
                .get("argv")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            if let Some(pairs) = req.get("pathMap").and_then(Value::as_array) {
                let map: Vec<(String, String)> = pairs
                    .iter()
                    .filter_map(|p| {
                        let a = p.as_array()?;
                        Some((a.first()?.as_str()?.to_string(), a.get(1)?.as_str()?.to_string()))
                    })
                    .collect();
                if !map.is_empty() {
                    let known: Vec<String> = map.iter().map(|(k, _)| k.clone()).collect();
                    argv = argv
                        .into_iter()
                        .map(|arg| {
                            crate::wsl::paths::rewrite_path_text(
                                &arg,
                                |p| {
                                    for (from, to) in &map {
                                        if p.eq_ignore_ascii_case(from) {
                                            return to.clone();
                                        }
                                    }
                                    crate::wsl::paths::win_to_wsl(p, "/mnt")
                                },
                                &known,
                            )
                        })
                        .collect();
                }
            }
            if let Some(tok) = req.get("confirmToken").and_then(Value::as_str)
                && !tok.is_empty()
                && !argv.iter().any(|a| a == "--confirm")
            {
                argv.push("--confirm".to_string());
                argv.push(tok.to_string());
            }
            let cwd = req
                .get("cwd")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .filter(|p| p.exists())
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            let mut env_pairs = Vec::new();
            const BLOCKED_ENV: &[&str] = &[
                "SWARM_HOME",
                "SWARM_CONFIG",
                "SWARM_CONFIRMED",
                "SWARM_CONFIRM_KEY",
                "PATH",
                "LD_PRELOAD",
                "LD_LIBRARY_PATH",
            ];
            if let Some(obj) = req.get("env").and_then(Value::as_object) {
                for (k, v) in obj {
                    if BLOCKED_ENV.iter().any(|b| b.eq_ignore_ascii_case(k)) {
                        continue;
                    }
                    if let Some(s) = v.as_str() {
                        env_pairs.push((k.clone(), s.to_string()));
                    }
                }
            }
            env_pairs.push(("SWARM_HOME".to_string(), state.to_string_lossy().into_owned()));
            let mut temp_cfg: Option<PathBuf> = None;
            if let Some(win_cfg) = req.get("config").filter(|v| v.is_object()) {
                let home_str = std::env::var("HOME").unwrap_or_else(|_| "/root".to_string());
                if let Ok(derived) = crate::wsl::derived_config::derive_config(win_cfg, &home_str, "/mnt") {
                    let cfg_path = crate::fsx::unique_temp(&state.join("exec-cfg.json"));
                    if crate::wsl::derived_config::write_derived_config(&derived, &cfg_path).is_ok() {
                        env_pairs.push((
                            "SWARM_CONFIG".to_string(),
                            cfg_path.to_string_lossy().into_owned(),
                        ));
                        temp_cfg = Some(cfg_path);
                    }
                }
            }
            let code =
                run_engine_in_copy(&effective_root, &cmd, &argv, &cwd, &env_pairs, emit, abort_rx)
                    .await;
            if let Some(p) = temp_cfg {
                let _ = std::fs::remove_file(p);
            }
            code
        })
    })
}
