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

/// Default in-process `/exec` handler wired into `ServiceConfig`.
pub fn make_default_exec_handler(plugin_root: PathBuf, state_dir: PathBuf) -> crate::wsl::service::ExecHandler {
    std::sync::Arc::new(move |req: Value, emit, abort_rx| {
        let root = plugin_root.clone();
        let state = state_dir.clone();
        Box::pin(async move {
            let cmd = req
                .get("cmd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if cmd.is_empty() {
                let _ = emit.send(ExecFrame::err("swarm: exec request missing cmd"));
                return 1;
            }
            let argv: Vec<String> = req
                .get("argv")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let cwd = req
                .get("cwd")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .filter(|p| p.exists())
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            let mut env_pairs = vec![("SWARM_HOME".to_string(), state.to_string_lossy().into_owned())];
            if let Some(obj) = req.get("env").and_then(Value::as_object) {
                for (k, v) in obj {
                    if let Some(s) = v.as_str() {
                        env_pairs.push((k.clone(), s.to_string()));
                    }
                }
            }
            run_engine_in_copy(&root, &cmd, &argv, &cwd, &env_pairs, emit, abort_rx).await
        })
    })
}
