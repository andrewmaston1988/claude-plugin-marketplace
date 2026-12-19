use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::http::client::HttpClient;
use crate::wsl::protocol::{ExecFrame, PROTOCOL};
use crate::wsl::run_mirror::{mirror_runs, stop_mirrored_run};

pub const HEALTH_WAIT_SECS: u64 = 15;

pub fn service_base_url(port: u16) -> String {
    format!("http://127.0.0.1:{port}/{PROTOCOL}")
}

/// Spawn `start "" /b wsl.exe -d <distro> --exec bash -lc "swarm-service hold"` on Windows
/// so the distro stays awake while the service has live runs (`src/wsl/client.mjs:44-58`).
pub fn keepalive_argv(distro: &str) -> Vec<String> {
    vec![
        "/C".to_string(),
        "start".to_string(),
        "".to_string(),
        "/b".to_string(),
        "wsl.exe".to_string(),
        "-d".to_string(),
        distro.to_string(),
        "--exec".to_string(),
        "bash".to_string(),
        "-lc".to_string(),
        "~/.local/bin/swarm-service hold".to_string(),
    ]
}

/// Poll `GET /v1/health` until reachable or `max_wait` (default 15s) elapses.
pub async fn wait_for_health(base: &str, token: &str, max_wait: Duration) -> Result<Value, String> {
    let client = HttpClient::new();
    let headers = vec![("Authorization".to_string(), format!("Bearer {token}"))];
    let url = format!("{}/health", base.trim_end_matches('/'));
    let deadline = Instant::now() + max_wait;
    let mut last_err;
    loop {
        match client.get(&url, &headers, Duration::from_secs(2)).await {
            Ok(resp) if resp.ok => {
                return resp.json();
            }
            Ok(resp) => {
                last_err = format!("HTTP {}", resp.status);
            }
            Err(e) => {
                last_err = e;
            }
        }
        if Instant::now() >= deadline {
            return Err(format!("WSL service did not become healthy: {last_err}"));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Forward a command to `POST /v1/exec`, parse NDJSON frames, emit lines to callbacks,
/// and return the engine exit code.
pub async fn forward_exec<FOut, FErr>(
    base: &str,
    token: &str,
    req_body: &Value,
    mut on_out: FOut,
    mut on_err: FErr,
) -> Result<i32, String>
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
    let resp = client
        .post(&url, &headers, payload, Duration::from_secs(3600))
        .await?;
    if !resp.ok {
        let msg = resp
            .json()
            .ok()
            .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {}", resp.status));
        return Err(msg);
    }
    let text = resp.text();
    let mut exit_code = 1;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(frame) = serde_json::from_str::<ExecFrame>(trimmed) else {
            continue;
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
            ExecFrame::Git { .. } => {}
        }
    }
    Ok(exit_code)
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
