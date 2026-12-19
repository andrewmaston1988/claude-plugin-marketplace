use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::reap::kill_leaf_process_tree;

pub const CHECK_DEADLINE_MS: u64 = 120_000;
const OUTPUT_TOKEN: &str = "{output}";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckOutcome {
    Pass,
    Reject,
    Broken,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckResult {
    pub outcome: CheckOutcome,
    pub text: String,
}

pub fn check_output_path(results_dir: &Path, task_id: &str) -> PathBuf {
    results_dir.join("results").join(format!("{task_id}.check.txt"))
}

pub fn check_argv(check: &[String], output_path: &Path) -> Vec<String> {
    let out_str = output_path.to_string_lossy();
    check
        .iter()
        .map(|arg| {
            if arg.contains(OUTPUT_TOKEN) {
                arg.replace(OUTPUT_TOKEN, &out_str)
            } else {
                arg.clone()
            }
        })
        .collect()
}

async fn drain_bounded(
    mut reader: impl tokio::io::AsyncRead + Unpin,
    cap: usize,
    sink: Arc<Mutex<Vec<u8>>>,
) {
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let mut kept = sink.lock().unwrap();
                if kept.len() < cap {
                    let take = (cap - kept.len()).min(n);
                    kept.extend_from_slice(&buf[..take]);
                }
            }
        }
    }
}

fn take_sink(sink: &Arc<Mutex<Vec<u8>>>) -> String {
    let bytes = sink.lock().unwrap();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Port of `runCheck` (`src/scheduler/check-run.mjs:60-144`).
pub async fn run_check(
    task_id: &str,
    check: &[String],
    output: &str,
    cwd: &Path,
    results_dir: &Path,
    cap: usize,
    deadline_ms: u64,
    cancelled: Option<Arc<AtomicBool>>,
) -> CheckResult {
    let output_path = check_output_path(results_dir, task_id);
    if let Some(parent) = output_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Err(e) = tokio::fs::write(&output_path, output).await {
        return CheckResult {
            outcome: CheckOutcome::Broken,
            text: format!("output check could not write output file: {e}"),
        };
    }
    let argv = check_argv(check, &output_path);
    if argv.is_empty() {
        return CheckResult {
            outcome: CheckOutcome::Broken,
            text: "output check has empty argv".to_string(),
        };
    }

    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return CheckResult {
                outcome: CheckOutcome::Broken,
                text: format!("output check could not start (check[0] '{}'): {e}", argv[0]),
            };
        }
    };
    let pid = child.id().unwrap_or(0);
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let out_sink = Arc::new(Mutex::new(Vec::new()));
    let err_sink = Arc::new(Mutex::new(Vec::new()));
    let out_sink_c = Arc::clone(&out_sink);
    let err_sink_c = Arc::clone(&err_sink);
    let out_task = tokio::spawn(async move {
        if let Some(s) = stdout {
            drain_bounded(s, cap, out_sink_c).await;
        }
    });
    let err_task = tokio::spawn(async move {
        if let Some(s) = stderr {
            drain_bounded(s, cap, err_sink_c).await;
        }
    });

    let deadline = tokio::time::sleep(Duration::from_millis(deadline_ms));
    tokio::pin!(deadline);

    enum WaitEnd {
        Exited(Option<i32>),
        TimedOut,
        Cancelled,
    }

    let end = loop {
        tokio::select! {
            res = child.wait() => {
                break WaitEnd::Exited(res.ok().and_then(|s| s.code()));
            }
            _ = &mut deadline => {
                break WaitEnd::TimedOut;
            }
            _ = tokio::time::sleep(Duration::from_millis(100)), if cancelled.is_some() => {
                if cancelled.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
                    break WaitEnd::Cancelled;
                }
            }
        }
    };

    match end {
        WaitEnd::TimedOut => {
            kill_leaf_process_tree(pid);
            let _ = child.kill().await;
            let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
            let _ = tokio::time::timeout(Duration::from_millis(500), out_task).await;
            let _ = tokio::time::timeout(Duration::from_millis(500), err_task).await;
            let out = take_sink(&out_sink);
            let err = take_sink(&err_sink);
            let combined = [out.trim(), err.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            let msg = format!("output check timed out after {deadline_ms} ms and was killed\n{combined}");
            CheckResult {
                outcome: CheckOutcome::Broken,
                text: msg.trim().chars().take(cap).collect(),
            }
        }
        WaitEnd::Cancelled => {
            kill_leaf_process_tree(pid);
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            CheckResult {
                outcome: CheckOutcome::Cancelled,
                text: "output check stopped: the run was stopped".to_string(),
            }
        }
        WaitEnd::Exited(code) => {
            let drain = Duration::from_secs(2);
            if tokio::time::timeout(drain, &mut std::pin::pin!(out_task)).await.is_err() {
                // Descendant holding stdout open: keep bytes already drained.
            }
            if tokio::time::timeout(drain, &mut std::pin::pin!(err_task)).await.is_err() {
                // Descendant holding stderr open: keep bytes already drained.
            }
            let out = take_sink(&out_sink);
            let err = take_sink(&err_sink);
            let combined = [out.trim(), err.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            let capped: String = combined.chars().take(cap).collect();
            match code {
                Some(0) => CheckResult {
                    outcome: CheckOutcome::Pass,
                    text: String::new(),
                },
                Some(1) => CheckResult {
                    outcome: CheckOutcome::Reject,
                    text: if capped.is_empty() {
                        "the check rejected the output with no message".to_string()
                    } else {
                        capped
                    },
                },
                other => CheckResult {
                    outcome: CheckOutcome::Broken,
                    text: format!("output check exited {}: {capped}", other.map(|c| c.to_string()).unwrap_or_else(|| "null".to_string()))
                        .trim()
                        .to_string(),
                },
            }
        }
    }
}
