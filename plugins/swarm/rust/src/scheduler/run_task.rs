use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::clock;
use crate::dispatch::{DispatchOptions, build_dispatch, dispatch_to_spawnable};
use crate::governance::GovernanceIo;
use crate::io::Io;
use crate::log_line_filter::filter_log_line;
use crate::reap::kill_leaf_process_tree;
use crate::results::log::append_run_log;
use crate::scheduler::reask::write_schema_file;
use crate::stream::{ShellRefusal, create_runner_parser};
use crate::tokens::Tokens;

pub const EXIT_DRAIN_MS: u64 = 2_000;

#[derive(Debug, Clone, Default)]
pub struct TaskRunResult {
    pub ok: bool,
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
    pub output: String,
    pub raw_output: Option<String>,
    pub output_json: Option<Value>,
    pub session_id: Option<String>,
    pub real_model: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub runner: Option<String>,
    pub tokens: Tokens,
    pub cost_usd: Option<f64>,
    pub num_turns: Option<u64>,
    pub error_code: Option<String>,
    pub stop_reason: Option<String>,
    pub shell_refused: Vec<ShellRefusal>,
    pub quota_hit: bool,
    pub rate_limited: bool,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub commits: usize,
}

impl TaskRunResult {
    pub fn to_json(&self, task_id: &str, state: &str) -> Value {
        let mut map = Map::new();
        map.insert("id".to_string(), json!(task_id));
        map.insert("state".to_string(), json!(state));
        map.insert("ok".to_string(), json!(self.ok));
        if let Some(c) = self.exit_code {
            map.insert("exit".to_string(), json!(c));
        }
        map.insert("durationMs".to_string(), json!(self.duration_ms));
        if let Some(ref p) = self.provider {
            map.insert("provider".to_string(), json!(p));
        }
        if let Some(ref m) = self.model {
            map.insert("model".to_string(), json!(m));
        }
        if let Some(ref rm) = self.real_model {
            map.insert("realModel".to_string(), json!(rm));
        }
        if let Some(ref r) = self.runner {
            map.insert("runner".to_string(), json!(r));
        }
        if let Some(ref sid) = self.session_id {
            map.insert("sessionId".to_string(), json!(sid));
        }
        if self.tokens.total() > 0 {
            map.insert("tokens".to_string(), self.tokens.to_value());
        }
        if let Some(c) = self.cost_usd {
            map.insert("costUsd".to_string(), json!(c));
        }
        if let Some(nt) = self.num_turns {
            map.insert("numTurns".to_string(), json!(nt));
        }
        if let Some(ref ec) = self.error_code {
            map.insert("errorCode".to_string(), json!(ec));
        }
        if let Some(ref sr) = self.stop_reason {
            map.insert("stopReason".to_string(), json!(sr));
        }
        if let Some(ref b) = self.branch {
            map.insert("branch".to_string(), json!(b));
        }
        if let Some(ref w) = self.worktree {
            map.insert("worktree".to_string(), json!(w));
        }
        if let Some(ref oj) = self.output_json {
            map.insert("outputJson".to_string(), oj.clone());
        }
        map.insert("output".to_string(), json!(self.output));
        if let Some(ref raw) = self.raw_output {
            map.insert("rawOutput".to_string(), json!(raw));
        }
        Value::Object(map)
    }
}

/// Expand `{{result:<id>}}`, `{{resultPath:<id>}}`, `{{dep.<id>.output}}`, `{{dep.<id>.json.<path>}}`,
/// `{{dep.<id>.branch}}`, and `{{dep.<id>.ok}}` (`src/scheduler/run-task.mjs:59`).
pub fn substitute_templates(
    template: &str,
    dep_results: &HashMap<String, Value>,
    results_dir: Option<&Path>,
) -> String {
    let mut out = template.to_string();
    for (id, res) in dep_results {
        if let Some(text) = res.get("output").and_then(Value::as_str) {
            out = out.replace(&format!("{{{{result:{id}}}}}"), text);
            out = out.replace(&format!("{{{{dep.{id}.output}}}}"), text);
            out = out.replace(&format!("{{{{result.{id}}}}}"), text);
        }
        if let Some(rdir) = results_dir {
            let rp = crate::results::store::result_path(rdir, id)
                .to_string_lossy()
                .replace('\\', "/");
            out = out.replace(&format!("{{{{resultPath:{id}}}}}"), &rp);
        }
        if let Some(branch) = res.get("branch").and_then(Value::as_str) {
            out = out.replace(&format!("{{{{dep.{id}.branch}}}}"), branch);
        }
        if let Some(ok) = res.get("ok").and_then(Value::as_bool) {
            out = out.replace(&format!("{{{{dep.{id}.ok}}}}"), if ok { "true" } else { "false" });
        }
        if let Some(obj) = res.get("outputJson").and_then(Value::as_object) {
            for (k, v) in obj {
                let s = match v {
                    Value::String(s) => s.clone(),
                    other => crate::json::to_string_js(other),
                };
                out = out.replace(&format!("{{{{dep.{id}.json.{k}}}}}"), &s);
            }
        }
    }
    out
}

fn matches_any_pattern(text: &str, patterns: &[String]) -> bool {
    let lower = text.to_ascii_lowercase();
    patterns
        .iter()
        .any(|p| !p.is_empty() && lower.contains(&p.to_ascii_lowercase()))
}

fn config_patterns(cfg: &Value, key: &str, defaults: &[&str]) -> Vec<String> {
    cfg.get(key)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_else(|| defaults.iter().map(|s| (*s).to_string()).collect())
}

/// Spawn one provider CLI leaf, stream stdout through the runner parser and filtered leaf log,
/// enforce timeout + 2 s exit drain, and return a normalized `TaskRunResult`.
#[allow(clippy::too_many_arguments)]
pub async fn run_task(
    task: &Value,
    prompt: &str,
    cfg: &Value,
    io: &Io,
    plugin_root: &Path,
    results_dir: &Path,
    governance_io: &GovernanceIo<'_>,
    cancelled: Option<Arc<AtomicBool>>,
) -> TaskRunResult {
    let start_ms = clock::now_ms();
    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("leaf");
    let provider = task.get("provider").and_then(Value::as_str).map(str::to_string);
    let model = task.get("model").and_then(Value::as_str).map(str::to_string);

    let schema_path = task
        .get("returns")
        .filter(|v| !v.is_null())
        .and_then(|s| write_schema_file(results_dir, task_id, s).ok());

    let dispatch = match build_dispatch(
        task,
        prompt,
        cfg,
        &DispatchOptions {
            plugin_root,
            env: &io.env,
            schema_path: schema_path.as_deref(),
            additional_dirs: &[],
            executable_override: None,
            governance_io,
        },
    ) {
        Ok(d) => d,
        Err(e) => {
            return TaskRunResult {
                ok: false,
                duration_ms: (clock::now_ms() - start_ms).max(0) as u64,
                output: e.message,
                provider,
                model,
                error_code: e.code.map(str::to_string).or_else(|| Some("dispatch".to_string())),
                ..TaskRunResult::default()
            };
        }
    };

    let spawnable = match dispatch_to_spawnable(&dispatch, "node", None) {
        Ok(s) => s,
        Err(msg) => {
            return TaskRunResult {
                ok: false,
                duration_ms: (clock::now_ms() - start_ms).max(0) as u64,
                output: msg,
                provider: Some(dispatch.provider),
                model: Some(dispatch.model),
                runner: Some(dispatch.runner),
                error_code: Some("spawn".to_string()),
                ..TaskRunResult::default()
            };
        }
    };

    let cwd = task
        .get("cwd")
        .and_then(Value::as_str)
        .map(Path::new)
        .unwrap_or_else(|| Path::new("."));

    let mut cmd = Command::new(&spawnable.cmd);
    cmd.args(&spawnable.args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .envs(&io.env)
        .envs(&dispatch.env)
        .env("SWARM_LEAF", "1");
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    #[cfg(unix)]
    cmd.process_group(0);

    let spawn_ms = clock::now_ms();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return TaskRunResult {
                ok: false,
                duration_ms: (clock::now_ms() - start_ms).max(0) as u64,
                output: format!("failed to spawn '{}': {e}", spawnable.cmd),
                provider: Some(dispatch.provider),
                model: Some(dispatch.model),
                runner: Some(dispatch.runner),
                error_code: Some("spawn".to_string()),
                ..TaskRunResult::default()
            };
        }
    };

    let pid = child.id().unwrap_or(0);
    let _ = append_run_log(
        results_dir,
        &json!({
            "ts": clock::ms_to_iso(spawn_ms),
            "event": "leaf-spawn",
            "id": task_id,
            "pid": pid,
            "startedMs": spawn_ms,
            "host": crate::host::current_host_id(),
        }),
    );

    let log_path = results_dir.join("results").join(format!("{task_id}.log"));
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let log_path_clone = log_path.clone();
    let stdout_buf = Arc::new(Mutex::new(String::new()));
    let stderr_buf = Arc::new(Mutex::new(String::new()));
    let stdout_buf_c = Arc::clone(&stdout_buf);
    let stderr_buf_c = Arc::clone(&stderr_buf);

    let out_handle = tokio::spawn(async move {
        let mut log_file = OpenOptions::new().create(true).append(true).open(&log_path_clone).ok();
        let mut pending: Vec<u8> = Vec::new();
        if let Some(mut s) = stdout {
            let mut buf = [0u8; 8192];
            while let Ok(n) = s.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                pending.extend_from_slice(&buf[..n]);
                while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
                    let raw_line: Vec<u8> = pending.drain(..=pos).collect();
                    let line = String::from_utf8_lossy(&raw_line);
                    stdout_buf_c.lock().unwrap().push_str(&line);
                    if let (Some(f), Some(filtered)) = (&mut log_file, filter_log_line(&line)) {
                        let _ = f.write_all(filtered.as_bytes());
                    }
                }
                if pending.len() > 2 * 1024 * 1024 {
                    let line = String::from_utf8_lossy(&pending).into_owned();
                    pending.clear();
                    stdout_buf_c.lock().unwrap().push_str(&line);
                }
            }
            if !pending.is_empty() {
                let line = String::from_utf8_lossy(&pending);
                stdout_buf_c.lock().unwrap().push_str(&line);
                if let (Some(f), Some(filtered)) = (&mut log_file, filter_log_line(&line)) {
                    let _ = f.write_all(filtered.as_bytes());
                }
            }
        }
    });
    let err_handle = tokio::spawn(async move {
        const MAX_STDERR_BYTES: usize = 64 * 1024;
        if let Some(mut s) = stderr {
            let mut buf = [0u8; 4096];
            while let Ok(n) = s.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut guard = stderr_buf_c.lock().unwrap();
                if guard.len() < MAX_STDERR_BYTES {
                    guard.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            }
        }
    });

    let timeout_ms = task
        .get("timeoutMs")
        .or_else(|| cfg.get("timeoutMs"))
        .and_then(Value::as_u64)
        .unwrap_or(crate::config::DEFAULT_TIMEOUT_MS);
    let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
    tokio::pin!(deadline);

    let mut timed_out = false;
    let mut stopped = false;
    let exit_code = loop {
        tokio::select! {
            res = child.wait() => break res.ok().and_then(|s| s.code()),
            _ = &mut deadline => {
                timed_out = true;
                kill_leaf_process_tree(pid);
                let _ = child.kill().await;
                break None;
            }
            _ = tokio::time::sleep(Duration::from_millis(100)), if cancelled.is_some() => {
                if cancelled.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
                    stopped = true;
                    kill_leaf_process_tree(pid);
                    let _ = child.kill().await;
                    break None;
                }
            }
        }
    };

    let drain = Duration::from_millis(io.exit_drain_ms);
    let out_abort = out_handle.abort_handle();
    if tokio::time::timeout(drain, out_handle).await.is_err() {
        out_abort.abort();
    }
    let err_abort = err_handle.abort_handle();
    if tokio::time::timeout(drain, err_handle).await.is_err() {
        err_abort.abort();
    }
    let raw_stdout = stdout_buf.lock().unwrap().clone();
    let raw_stderr = stderr_buf.lock().unwrap().clone();

    let settled_ms = clock::now_ms();
    let _ = append_run_log(
        results_dir,
        &json!({
            "ts": clock::ms_to_iso(settled_ms),
            "event": "leaf-settle",
            "id": task_id,
            "settledMs": settled_ms,
        }),
    );

    let resumed = task.get("resume").and_then(Value::as_str).is_some();
    let mut parser = create_runner_parser(&dispatch.parser, resumed)
        .unwrap_or_else(|_| create_runner_parser("claude", resumed).unwrap());
    parser.feed(&raw_stdout, &mut |_| {});
    parser.end(&mut |_| {});
    let parsed = parser.result();

    let combined_text = format!("{raw_stdout}\n{raw_stderr}\n{}", parsed.output);
    let quota_pats = config_patterns(cfg, "quotaPatterns", &["usage limit reached", "out of extra usage"]);
    let rate_pats = config_patterns(cfg, "rateLimitPatterns", &["rate limit", "too many requests", "429"]);
    let quota_hit = matches_any_pattern(&combined_text, &quota_pats);
    let rate_limited = !quota_hit && matches_any_pattern(&combined_text, &rate_pats);

    // Claude legacy plain-text escape hatch: exit 0 with non-JSON stdout succeeds as plain text.
    let claude_plain_text = dispatch.parser == "claude"
        && exit_code == Some(0)
        && parsed
            .error
            .as_ref()
            .is_some_and(|e| e.code == "missing_terminal")
        && !raw_stdout.trim().is_empty()
        && !raw_stdout.trim_start().starts_with('{');

    let (ok, output, error_code) = if stopped {
        (false, "stopped".to_string(), Some("stopped".to_string()))
    } else if timed_out {
        (
            false,
            format!("timed out after {timeout_ms}ms"),
            Some("timeout".to_string()),
        )
    } else if claude_plain_text {
        (true, raw_stdout.trim().to_string(), None)
    } else if exit_code == Some(0) && parsed.error.is_none() && parsed.terminal {
        (true, parsed.output.clone(), None)
    } else {
        let code = if quota_hit {
            "quota".to_string()
        } else if rate_limited {
            "rate-limited".to_string()
        } else {
            parsed
                .error
                .as_ref()
                .map(|e| e.code.clone())
                .unwrap_or_else(|| format!("exit-{}", exit_code.unwrap_or(-1)))
        };
        let msg = parsed
            .error
            .as_ref()
            .map(|e| e.message.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                let e = raw_stderr.trim();
                (!e.is_empty()).then(|| e.to_string())
            })
            .unwrap_or_else(|| format!("runner exited with code {:?}", exit_code));
        (false, msg, Some(code))
    };

    TaskRunResult {
        ok,
        exit_code,
        duration_ms: (settled_ms - start_ms).max(0) as u64,
        output,
        raw_output: None,
        output_json: None,
        session_id: parsed.session_id,
        real_model: parsed.real_model,
        provider: Some(dispatch.provider),
        model: Some(dispatch.model),
        runner: Some(dispatch.runner),
        tokens: parsed.usage,
        cost_usd: parsed.cost_usd,
        num_turns: parsed.num_turns,
        error_code,
        stop_reason: parsed.stop_reason,
        shell_refused: parsed.shell_refused,
        quota_hit,
        rate_limited,
        branch: None,
        worktree: None,
        commits: 0,
    }
}
