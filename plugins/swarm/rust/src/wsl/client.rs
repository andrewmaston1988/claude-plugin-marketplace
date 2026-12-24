use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::http::client::HttpClient;
use crate::wsl::protocol::{ExecFrame, PROTOCOL};
use crate::wsl::run_mirror::{mirror_runs, stop_mirrored_run};

pub const HEALTH_WAIT_SECS: u64 = 15;

/// How long to wait for one answer. A busy machine can take seconds to give it.
const STATUS_ANSWER_WAIT: Duration = Duration::from_secs(HEALTH_WAIT_SECS);
const HOLD_ANSWER_WAIT: Duration = Duration::from_secs(30);

pub fn service_base_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/{PROTOCOL}")
}

/// Arguments for `wsl.exe` spawned directly with `DETACHED_PROCESS | CREATE_NO_WINDOW`
/// so the distro stays awake while the service has live runs without flashing a console window.
pub fn keepalive_argv(distro: &str) -> Vec<String> {
    vec![
        "-d".to_string(),
        distro.to_string(),
        "--exec".to_string(),
        "bash".to_string(),
        "-lc".to_string(),
        "~/.local/bin/swarm-service hold".to_string(),
    ]
}

/// One `GET /v1/health`, answered within `timeout`.
async fn health_once(base: &str, token: &str, timeout: Duration) -> Result<Value, String> {
    let headers = vec![("Authorization".to_string(), format!("Bearer {token}"))];
    let url = format!("{}/health", base.trim_end_matches('/'));
    let resp = HttpClient::new().get(&url, &headers, timeout).await?;
    if resp.ok { resp.json() } else { Err(format!("HTTP {}", resp.status)) }
}

/// Poll `GET /v1/health` until reachable or `max_wait` (default 15s) elapses. One attempt may
/// take half the time left, so a slow answer is heard and a dead connection is still retried.
pub async fn wait_for_health(base: &str, token: &str, max_wait: Duration) -> Result<Value, String> {
    let short = Duration::from_secs(2);
    poll_health(base, token, max_wait, |left| (left / 2).max(short)).await
}

/// Health for a status report: a refused connection is retried for 2 s, since the service may be
/// starting, and one that is accepted gets longer to answer.
pub async fn health_now(base: &str, token: &str) -> Result<Value, String> {
    poll_health(base, token, Duration::from_secs(2), |_| STATUS_ANSWER_WAIT).await
}

async fn poll_health(
    base: &str,
    token: &str,
    max_wait: Duration,
    attempt: impl Fn(Duration) -> Duration,
) -> Result<Value, String> {
    let deadline = Instant::now() + max_wait;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let last_err = match health_once(base, token, attempt(left)).await {
            Ok(health) => return Ok(health),
            Err(e) => e,
        };
        if Instant::now() >= deadline {
            return Err(format!("WSL service did not become healthy: {last_err}"));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Keep a WSL distro awake by polling `/v1/health` until no live runs remain.
/// Waits up to `grace` for `live > 0` before exiting on an initial `live == 0` so a
/// keepalive spawned before snapshot push / `/v1/exec` does not race and exit early.
/// A missed answer is not "idle": WSL stops an unheld distro and every run in it, so the
/// hold gives up only after `grace` without one.
pub async fn hold_until_idle(
    base: &str,
    token: &str,
    grace: Duration,
    poll_interval: Duration,
) {
    let mut saw_live = false;
    let grace_deadline = Instant::now() + grace;
    let mut last_answer = Instant::now();
    let short_wait = poll_interval.min(Duration::from_secs(1));
    loop {
        let wait = match health_once(base, token, HOLD_ANSWER_WAIT).await {
            Ok(h) => {
                last_answer = Instant::now();
                if h.get("live").and_then(Value::as_u64).unwrap_or(0) > 0 {
                    saw_live = true;
                    poll_interval
                } else if !saw_live && Instant::now() < grace_deadline {
                    short_wait
                } else {
                    break;
                }
            }
            Err(_) if last_answer.elapsed() < grace => short_wait,
            Err(_) => break,
        };
        tokio::time::sleep(wait).await;
    }
}

/// Forward a command to `POST /v1/exec`, parse NDJSON frames, emit lines to callbacks,
/// and return `(exit_code, git_transfers)`.
pub async fn forward_exec_frames<FOut, FErr>(
    base: &str,
    token: &str,
    req_body: &Value,
    mut on_out: FOut,
    mut on_err: FErr,
) -> Result<(i32, Vec<Value>), String>
where
    FOut: FnMut(&str),
    FErr: FnMut(&str),
{
    let client = HttpClient::new();
    let headers = vec![
        ("Authorization".to_string(), format!("Bearer {token}")),
        ("Content-Type".to_string(), "application/json".to_string()),
    ];
    let url = format!("{}/exec", base.trim_end_matches('/'));
    let payload = serde_json::to_vec(req_body).map_err(|e| format!("encode exec: {e}"))?;
    let mut resp = client
        .send_raw(
            reqwest::Method::POST,
            &url,
            &headers,
            Some(payload),
            Duration::from_secs(3600),
        )
        .await?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let body = resp.bytes().await.unwrap_or_default();
        let msg = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {status}"));
        return Err(msg);
    }
    let mut exit_code = 1;
    let mut transfers = Vec::new();
    let mut pending = String::new();
    let mut process_line = |line: &str| {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(frame) = serde_json::from_str::<ExecFrame>(trimmed) else {
            return;
        };
        match frame {
            ExecFrame::Line { s, line } => {
                if s == "out" {
                    on_out(&line);
                } else {
                    on_err(&line);
                }
            }
            ExecFrame::Exit { exit } => {
                exit_code = exit;
            }
            ExecFrame::Git { git } => {
                transfers.push(git);
            }
        }
    };
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        pending.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(nl) = pending.find('\n') {
            let line: String = pending.drain(..=nl).collect();
            process_line(&line);
        }
    }
    if !pending.is_empty() {
        process_line(&pending);
    }
    Ok((exit_code, transfers))
}

/// Forward a command to `POST /v1/exec`, parse NDJSON frames, emit lines to callbacks,
/// and return the engine exit code.
pub async fn forward_exec<FOut, FErr>(
    base: &str,
    token: &str,
    req_body: &Value,
    on_out: FOut,
    on_err: FErr,
) -> Result<i32, String>
where
    FOut: FnMut(&str),
    FErr: FnMut(&str),
{
    forward_exec_frames(base, token, req_body, on_out, on_err)
        .await
        .map(|(code, _)| code)
}

/// Register a clone on the service (`PUT /v1/git/<name>`) with transient transport retries.
pub async fn register_clone(
    base: &str,
    token: &str,
    name: &str,
    logical: &str,
) -> Result<(), String> {
    let client = HttpClient::new();
    let headers = vec![
        ("Authorization".to_string(), format!("Bearer {token}")),
        ("Content-Type".to_string(), "application/json".to_string()),
    ];
    let url = format!("{}/git/{name}", base.trim_end_matches('/'));
    let body = serde_json::to_vec(&json!({ "logical": logical })).unwrap_or_default();
    let mut last_err = String::new();
    for attempt in 1..=3 {
        match client
            .put(&url, &headers, body.clone(), Duration::from_secs(10))
            .await
        {
            Ok(resp) if resp.ok => return Ok(()),
            Ok(resp) => {
                let msg = resp
                    .json()
                    .ok()
                    .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_else(|| format!("HTTP {}", resp.status));
                if resp.status < 500 {
                    return Err(msg);
                }
                last_err = msg;
            }
            Err(e) => last_err = e,
        }
        if attempt < 3 {
            tokio::time::sleep(Duration::from_millis(150 * attempt)).await;
        }
    }
    Err(last_err)
}

pub async fn refresh_for_reader(base: &str, token: &str) -> Result<(), String> {
    let _ = mirror_runs(base, token).await?;
    Ok(())
}

pub async fn stop_wsl_run(dir: &Path, base: &str, token: &str) -> Result<(), String> {
    stop_mirrored_run(dir, base, token).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

    #[test]
    fn forward_exec_streams_ndjson_frames_incrementally() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let server = thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\n\r\n"
            );
            let f1 = "{\"t\":\"line\",\"s\":\"out\",\"line\":\"first\"}\n";
            let _ = write!(s, "{:x}\r\n{f1}\r\n", f1.len());
            let _ = s.flush();
            // Wait until client has observed the first frame BEFORE sending exit.
            let _ = rx.recv_timeout(Duration::from_secs(3));
            let f2 = "{\"t\":\"exit\",\"exit\":0}\n";
            let _ = write!(s, "{:x}\r\n{f2}\r\n0\r\n\r\n", f2.len());
            let _ = s.flush();
        });

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_c = seen.clone();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let code = rt
            .block_on(forward_exec(
                &format!("http://{addr}/v1"),
                "tok",
                &json!({"argv": ["list"]}),
                move |line| {
                    seen_c.lock().unwrap().push(line.to_string());
                    let _ = tx.send(());
                },
                |_| {},
            ))
            .unwrap();
        assert_eq!(code, 0);
        assert_eq!(*seen.lock().unwrap(), vec!["first".to_string()]);
        let _ = server.join();
    }
}
