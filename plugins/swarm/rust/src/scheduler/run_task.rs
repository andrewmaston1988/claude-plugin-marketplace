use serde_json::{Value, json};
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
use crate::scheduler::session::StreamLog;
use crate::scheduler::reask::{
    config_patterns, decode_utf8_capped, matches_quota, matches_rate_limit, parse_quota_reset, write_schema_file,
};
pub use crate::scheduler::reask::substitute_templates;
use crate::stream::create_runner_parser;

pub use crate::io::EXIT_DRAIN_MS;
pub use crate::scheduler::result::TaskRunResult;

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

    // A displaced engine must not start a leaf: the process would write into the run the
    // successor now owns.
    if let Err(e) = crate::results::lock::assert_claim_held(results_dir) {
        let msg = e.to_string();
        return TaskRunResult {
            ok: false,
            duration_ms: (clock::now_ms() - start_ms).max(0) as u64,
            output: msg.clone(),
            provider: Some(dispatch.provider),
            model: Some(dispatch.model),
            runner: Some(dispatch.runner),
            error_code: Some("claim-lost".to_string()),
            claim_lost: Some(msg),
            ..TaskRunResult::default()
        };
    }

    // A pipeline-launched swarm keeps its own id; otherwise the run names the leaf, which
    // a reap reads as a lineage proof.
    let corr = io
        .env
        .get("CORRELATION_ID")
        .filter(|s| !s.is_empty())
        .cloned()
        .unwrap_or_else(|| {
            let run = results_dir
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            format!("swarm:{run}:{task_id}")
        });
    let mut cmd = Command::new(&spawnable.cmd);
    cmd.args(&spawnable.args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .envs(&io.env)
        .envs(&dispatch.env)
        .env("CORRELATION_ID", corr)
        .env("SWARM_LEAF", "1");
    if let Some(guard) = task.get("leafGuard") {
        if let Some(command) = guard.get("command").and_then(Value::as_str) {
            cmd.env("SWARM_LEAF_GUARD", command);
        }
        if let Some(name) = guard.get("name").and_then(Value::as_str) {
            cmd.env("SWARM_LEAF_GUARD_PROJECT", name);
        }
    }
    // A git `!` alias exports these; a leaf inheriting them runs git against the wrong repo.
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
    ] {
        cmd.env_remove(var);
    }
    #[cfg(windows)]
    cmd.creation_flags(crate::process::CREATE_NO_WINDOW);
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
    let resumed = task.get("resume").and_then(Value::as_str).is_some();
    let parser_name = dispatch.parser.clone();
    let quota_pats = config_patterns(cfg, "quotaPatterns", crate::config::DEFAULT_QUOTA_PATTERNS);
    let rate_pats = config_patterns(cfg, "rateLimitPatterns", crate::config::DEFAULT_RATE_LIMIT_PATTERNS);
    let quota_pats_c = quota_pats.clone();
    let rate_pats_c = rate_pats.clone();
    let provider_c = dispatch.provider.clone();

    struct OutState {
        parser: Box<dyn crate::stream::StreamParser>,
        plain_head: String,
        saw_non_ws: bool,
        starts_with_brace: bool,
        quota_hit: bool,
        rate_limited: bool,
    }
    let out_state = Arc::new(Mutex::new(OutState {
        parser: create_runner_parser(&parser_name, resumed)
            .unwrap_or_else(|_| create_runner_parser("claude", resumed).unwrap()),
        plain_head: String::new(),
        saw_non_ws: false,
        starts_with_brace: false,
        quota_hit: false,
        rate_limited: false,
    }));
    let out_state_c = Arc::clone(&out_state);
    #[derive(Default)]
    struct StderrRing {
        head: Vec<u8>,
        tail: Vec<u8>,
    }
    let stderr_ring = Arc::new(Mutex::new(StderrRing::default()));
    let stderr_ring_c = Arc::clone(&stderr_ring);

    let mut stream_log = StreamLog::new(task_id, &dispatch.provider, &dispatch.runner);
    let run_dir = results_dir.to_path_buf();
    let out_handle = tokio::spawn(async move {
        const MAX_PLAIN_HEAD_BYTES: usize = 64 * 1024;
        // A cold start empties the log: --force, --redo and an edited task must not carry
        // an earlier attempt's reads forward. A resumed session still holds them.
        let mut log_file = if resumed {
            OpenOptions::new().create(true).append(true).open(&log_path_clone).ok()
        } else {
            OpenOptions::new().create(true).write(true).truncate(true).open(&log_path_clone).ok()
        };
        let mut pending: Vec<u8> = Vec::new();
        let mut process_line = |line: &str| {
            let mut st = out_state_c.lock().unwrap();
            if !st.saw_non_ws {
                let trimmed = line.trim_start();
                if !trimmed.is_empty() {
                    st.saw_non_ws = true;
                    st.starts_with_brace = trimmed.starts_with('{');
                }
            }
            if !st.starts_with_brace && st.plain_head.len() < MAX_PLAIN_HEAD_BYTES {
                for ch in line.chars() {
                    if st.plain_head.len() + ch.len_utf8() > MAX_PLAIN_HEAD_BYTES {
                        break;
                    }
                    st.plain_head.push(ch);
                }
            }
            if !st.quota_hit && matches_quota(line, &quota_pats_c, Some(&provider_c)) {
                st.quota_hit = true;
            }
            if !st.rate_limited && matches_rate_limit(line, &rate_pats_c, Some(&provider_c)) {
                st.rate_limited = true;
            }
            let mut rows: Vec<Value> = Vec::new();
            st.parser.feed(line, &mut |ev| rows.extend(stream_log.row(ev, clock::now_ms())));
            drop(st);
            for row in &rows {
                let _ = append_run_log(&run_dir, row);
            }
            if let (Some(f), Some(filtered)) = (&mut log_file, filter_log_line(line)) {
                let _ = f.write_all(filtered.as_bytes());
            }
        };
        if let Some(mut s) = stdout {
            let mut buf = [0u8; 8192];
            while let Ok(n) = s.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                pending.extend_from_slice(&buf[..n]);
                while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
                    let raw_line: Vec<u8> = pending.drain(..=pos).collect();
                    process_line(&String::from_utf8_lossy(&raw_line));
                }
                if pending.len() > 2 * 1024 * 1024 {
                    let line = decode_utf8_capped(&pending);
                    pending.clear();
                    process_line(&line);
                }
            }
            if !pending.is_empty() {
                process_line(&String::from_utf8_lossy(&pending));
            }
        }
    });
    let err_handle = tokio::spawn(async move {
        const HEAD_BYTES: usize = 32 * 1024;
        const TAIL_BYTES: usize = 32 * 1024;
        if let Some(mut s) = stderr {
            let mut buf = [0u8; 4096];
            while let Ok(n) = s.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut ring = stderr_ring_c.lock().unwrap();
                let mut slice = &buf[..n];
                if ring.head.len() < HEAD_BYTES {
                    let take = (HEAD_BYTES - ring.head.len()).min(slice.len());
                    ring.head.extend_from_slice(&slice[..take]);
                    slice = &slice[take..];
                }
                if !slice.is_empty() {
                    ring.tail.extend_from_slice(slice);
                    if ring.tail.len() > TAIL_BYTES {
                        let drop_n = ring.tail.len() - TAIL_BYTES;
                        ring.tail.drain(..drop_n);
                    }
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
    let raw_stderr = {
        let ring = stderr_ring.lock().unwrap();
        let mut combined = ring.head.clone();
        if !ring.tail.is_empty() {
            combined.push(b'\n');
            combined.extend_from_slice(&ring.tail);
        }
        decode_utf8_capped(&combined)
    };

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

    let (parsed, plain_head, starts_with_brace, out_quota_hit, out_rate_limited) = {
        let mut st = out_state.lock().unwrap();
        st.parser.end(&mut |_| {});
        let head = std::mem::take(&mut st.plain_head);
        (st.parser.result(), head, st.starts_with_brace, st.quota_hit, st.rate_limited)
    };

    let err_and_out = format!("{raw_stderr}\n{}", parsed.output);
    // The runner gave up on the answer's format: a stray 429 in the transcript is no limit.
    let bad_format = parsed.error.as_ref().is_some_and(|e| e.code == "schema_error");
    let who = Some(dispatch.provider.as_str());
    let quota_hit = !bad_format && (out_quota_hit || matches_quota(&err_and_out, &quota_pats, who));
    let rate_limited = !(bad_format || quota_hit)
        && (out_rate_limited || matches_rate_limit(&err_and_out, &rate_pats, who));

    let quota_resets_at = quota_hit
        .then(|| {
            let message = parsed.error.as_ref().map_or("", |e| e.message.as_str());
            parse_quota_reset(message).or_else(|| parse_quota_reset(&err_and_out))
        })
        .flatten();

    // Claude legacy plain-text escape hatch: exit 0 with non-JSON stdout succeeds as plain text.
    let claude_plain_text = dispatch.parser == "claude"
        && exit_code == Some(0)
        && parsed
            .error
            .as_ref()
            .is_some_and(|e| e.code == "missing_terminal")
        && !starts_with_brace
        && !plain_head.trim().is_empty();

    let mut raw_output = None;
    let (ok, output, error_code) = if stopped {
        (false, "stopped".to_string(), Some("stopped".to_string()))
    } else if timed_out {
        // The leaf's partial answer is still evidence of what it did before the cut.
        let partial = if !parsed.output.trim().is_empty() {
            parsed.output.trim().to_string()
        } else {
            plain_head.trim().to_string()
        };
        let timeout = format!("timed out after {timeout_ms}ms");
        if partial.is_empty() {
            (false, timeout, Some("timeout".to_string()))
        } else {
            raw_output = Some(partial.clone());
            (
                false,
                format!("{timeout}\n{partial}"),
                Some("timeout".to_string()),
            )
        }
    } else if claude_plain_text {
        (true, plain_head.trim().to_string(), None)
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
        prompt: Some(prompt.to_string()),
        output,
        raw_output,
        output_json: None,
        session_id: parsed.session_id,
        real_model: parsed.real_model,
        provider: Some(dispatch.provider),
        model: Some(dispatch.model),
        runner: Some(dispatch.runner),
        tokens: parsed.usage,
        cost_usd: parsed.cost_usd,
        api_key_source: parsed.api_key_source,
        num_turns: parsed.num_turns,
        error_code,
        stop_reason: parsed.stop_reason,
        shell_refused: parsed.shell_refused,
        // A leaf that answered met no limit, whatever words its transcript quotes.
        quota_hit: quota_hit && !ok,
        quota_resets_at: quota_resets_at.filter(|_| !ok),
        rate_limited: rate_limited && !ok,
        ..TaskRunResult::default()
    }
}
