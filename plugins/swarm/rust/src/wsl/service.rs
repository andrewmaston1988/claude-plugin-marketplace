use serde_json::{Value, json};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::AsyncWriteExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, oneshot};

use crate::runlog::run_liveness;
use crate::wsl::git_http::serve_git_stream;
use crate::wsl::http_io::{
    percent_decode, read_http_body, read_http_head, refuse, write_json, write_response,
};
use crate::wsl::paths::host_id;
use crate::wsl::protocol::{
    ExecFrame, MAX_BODY_BYTES, PROTOCOL, bearer_matches, host_allowed, strip_protocol_prefix,
};
use crate::wsl::repos::{CloneError, clone_identity, clone_path, ensure_clone};
use crate::wsl::run_dirs::{list_service_runs, run_dir_by_id, run_file, stop_service_run};

pub type TokenReader = Arc<dyn Fn() -> Result<String, String> + Send + Sync>;
pub type ExecHandler = Arc<
    dyn Fn(
            Value,
            mpsc::UnboundedSender<ExecFrame>,
            oneshot::Receiver<()>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = i32> + Send>>
        + Send
        + Sync,
>;

pub const SNAPSHOT_PRUNE_MIN_AGE: std::time::Duration = std::time::Duration::from_secs(600);

struct LiveGuard(Arc<AtomicUsize>);

impl LiveGuard {
    fn new(live: Arc<AtomicUsize>) -> Self {
        live.fetch_add(1, Ordering::SeqCst);
        Self(live)
    }
}

impl Drop for LiveGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
pub struct ServiceConfig {
    pub port: u16,
    pub read_token: TokenReader,
    pub version: String,
    pub clone_root: Option<PathBuf>,
    pub runs_root: Option<PathBuf>,
    pub service_dir: Option<PathBuf>,
    pub snapshot_min_age: std::time::Duration,
    pub heartbeat_ms: i64,
    pub exec_handler: ExecHandler,
}

pub struct RunningService {
    pub addr: SocketAddr,
    shutdown_tx: Option<oneshot::Sender<()>>,
}

impl RunningService {
    pub fn port(&self) -> u16 {
        self.addr.port()
    }

    pub fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
    }
}

pub fn active_run_count(runs_root: Option<&Path>, heartbeat_ms: i64) -> usize {
    let Some(root) = runs_root else {
        return 0;
    };
    let mut count = 0usize;
    let Ok(keys) = fs::read_dir(root) else {
        return 0;
    };
    for key_ent in keys.flatten() {
        let Ok(names) = fs::read_dir(key_ent.path()) else {
            continue;
        };
        for name_ent in names.flatten() {
            let dir = name_ent.path();
            if !dir.join("run.log").exists() {
                continue;
            }
            let l = run_liveness(&dir, heartbeat_ms);
            if l.finished_ms.is_none() && l.stopped_ms.is_none() && l.aborted_ms.is_none() {
                count += 1;
            }
        }
    }
    count
}

async fn handle_connection(
    mut stream: TcpStream,
    bound_port: u16,
    cfg: Arc<ServiceConfig>,
    live: Arc<AtomicUsize>,
) {
    let req = match read_http_head(&mut stream).await {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err(code) => {
            refuse(&mut stream, code, "malformed HTTP request").await;
            return;
        }
    };

    let (path, query) = req
        .target
        .split_once('?')
        .unwrap_or((req.target.as_str(), ""));
    let route = match strip_protocol_prefix(path) {
        Ok(r) => format!("/{r}"),
        Err(msg) => {
            refuse(&mut stream, 426, &msg).await;
            return;
        }
    };
    if req.headers.contains_key("origin") {
        refuse(&mut stream, 403, "requests carrying an Origin header are refused").await;
        return;
    }
    if !host_allowed(req.headers.get("host").map(String::as_str), bound_port) {
        refuse(
            &mut stream,
            403,
            &format!("Host must be localhost:{bound_port} or 127.0.0.1:{bound_port}"),
        )
        .await;
        return;
    }
    let token = match (cfg.read_token)() {
        Ok(t) if !t.trim().is_empty() => t,
        _ => {
            refuse(
                &mut stream,
                401,
                "the service token is missing or empty — run swarm service install",
            )
            .await;
            return;
        }
    };
    if !bearer_matches(req.headers.get("authorization").map(String::as_str), &token) {
        refuse(&mut stream, 401, "bearer token missing or wrong").await;
        return;
    }

    if req.method == "GET" && route == "/health" {
        let active = active_run_count(cfg.runs_root.as_deref(), cfg.heartbeat_ms);
        let cur_live = live.load(Ordering::SeqCst).max(active);
        write_json(
            &mut stream,
            200,
            &json!({
                "protocol": PROTOCOL,
                "version": cfg.version,
                "host": host_id(),
                "live": cur_live,
            }),
        )
        .await;
        return;
    }

    if req.method == "POST" && route == "/exec" {
        let body = match read_http_body(&mut stream, &req.headers, req.leftover, MAX_BODY_BYTES).await
        {
            Ok(b) => b,
            Err(413) => {
                refuse(
                    &mut stream,
                    413,
                    &format!("exec body is over {MAX_BODY_BYTES} bytes"),
                )
                .await;
                return;
            }
            Err(code) => {
                refuse(&mut stream, code, "malformed HTTP request").await;
                return;
            }
        };
        let exec_req: Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                refuse(&mut stream, 400, "exec body is not JSON").await;
                return;
            }
        };
        let (tx, mut rx) = mpsc::unbounded_channel::<ExecFrame>();
        let (abort_tx, abort_rx) = oneshot::channel::<()>();
        live.fetch_add(1, Ordering::SeqCst);
        let handler = Arc::clone(&cfg.exec_handler);
        let exec_handle = tokio::spawn(async move { (handler)(exec_req, tx, abort_rx).await });

        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n";
        if stream.write_all(head.as_bytes()).await.is_err() {
            let _ = abort_tx.send(());
            let _ = exec_handle.await;
            live.fetch_sub(1, Ordering::SeqCst);
            return;
        }
        let mut aborted = false;
        while let Some(frame) = rx.recv().await {
            let line = frame.to_ndjson_line();
            if stream.write_all(line.as_bytes()).await.is_err() {
                let _ = abort_tx.send(());
                aborted = true;
                break;
            }
            let _ = stream.flush().await;
        }
        let code = exec_handle.await.unwrap_or(1);
        let prev_live = live.fetch_sub(1, Ordering::SeqCst);
        if prev_live == 1
            && active_run_count(cfg.runs_root.as_deref(), cfg.heartbeat_ms) == 0
            && let Some(service_dir) = cfg.service_dir.clone()
        {
            let clone_root = cfg.clone_root.clone();
            let runs_root = cfg.runs_root.clone();
            let live_check = Arc::clone(&live);
            let hb = cfg.heartbeat_ms;
            let min_age = cfg.snapshot_min_age;
            tokio::task::spawn_blocking(move || {
                if live_check.load(Ordering::SeqCst) == 0
                    && active_run_count(runs_root.as_deref(), hb) == 0
                {
                    let _ = crate::wsl::repos::prune_stale_snapshots(
                        &service_dir,
                        clone_root.as_deref(),
                        &std::collections::HashSet::new(),
                        min_age,
                    );
                }
            });
        }
        if !aborted {
            let end_line = ExecFrame::exit(code).to_ndjson_line();
            let _ = stream.write_all(end_line.as_bytes()).await;
            let _ = stream.flush().await;
        }
        return;
    }

    if route == "/runs" || route.starts_with("/runs/") {
        let Some(ref runs_root) = cfg.runs_root else {
            refuse(&mut stream, 404, "run dirs are unavailable").await;
            return;
        };
        let tail = route.strip_prefix("/runs").unwrap_or("");
        let mut segs = Vec::new();
        for raw_seg in tail.split('/').filter(|s| !s.is_empty()) {
            match percent_decode(raw_seg) {
                Ok(s) => segs.push(s),
                Err(()) => {
                    refuse(&mut stream, 400, "invalid run path").await;
                    return;
                }
            }
        }
        if req.method == "GET" && segs.is_empty() {
            write_json(&mut stream, 200, &json!({ "runs": list_service_runs(runs_root) })).await;
            return;
        }
        let dir = if segs.len() >= 3 {
            run_dir_by_id(runs_root, &segs[0], &segs[1])
        } else {
            None
        };
        let Some(dir) = dir else {
            refuse(&mut stream, 404, "no such run").await;
            return;
        };
        if req.method == "POST" && segs.len() == 3 && segs[2] == "stop" {
            if stop_service_run(&dir) {
                write_response(&mut stream, 204, None, &[], &[]).await;
            } else {
                refuse(&mut stream, 409, "the run has not started").await;
            }
            return;
        }
        if req.method == "GET" {
            let file_segs: Vec<&str> = segs[2..].iter().map(String::as_str).collect();
            if let Some(file) = run_file(&dir, &file_segs)
                && let Ok(bytes) = fs::read(&file)
            {
                write_response(&mut stream, 200, Some("application/octet-stream"), &[], &bytes)
                    .await;
                return;
            }
        }
        refuse(&mut stream, 404, "no such run file").await;
        return;
    }

    if let Some(after_git) = route.strip_prefix("/git/") {
        let Some(ref clone_root) = cfg.clone_root else {
            refuse(&mut stream, 404, "Git remote is unavailable").await;
            return;
        };
        let (encoded, endpoint) = after_git.split_once('/').unwrap_or((after_git, ""));
        let name = match percent_decode(encoded) {
            Ok(n) => n.strip_suffix(".git").unwrap_or(&n).to_string(),
            Err(()) => {
                refuse(&mut stream, 400, "invalid Git clone name").await;
                return;
            }
        };
        let physical = match clone_path(clone_root, &name) {
            Ok(p) => p,
            Err(_) => {
                refuse(&mut stream, 400, "invalid Git clone name").await;
                return;
            }
        };
        if req.method == "PUT" && endpoint.is_empty() && query.is_empty() {
            let body = match read_http_body(&mut stream, &req.headers, req.leftover, 8192).await {
                Ok(b) => b,
                Err(413) => {
                    refuse(&mut stream, 413, "Git clone registration is too large").await;
                    return;
                }
                Err(code) => {
                    refuse(&mut stream, code, "malformed HTTP request").await;
                    return;
                }
            };
            let reg: Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) => {
                    refuse(&mut stream, 400, "Git clone registration is not JSON").await;
                    return;
                }
            };
            let logical = reg.get("logical").and_then(Value::as_str).unwrap_or("");
            match ensure_clone(&name, logical, clone_root, true) {
                Ok(_) => write_response(&mut stream, 204, None, &[], &[]).await,
                Err(CloneError::Foreign(m)) => refuse(&mut stream, 409, &m).await,
                Err(CloneError::Git(m)) => refuse(&mut stream, 500, &m).await,
            }
            return;
        }
        let is_adv = req.method == "GET"
            && endpoint == "info/refs"
            && (query == "service=git-upload-pack" || query == "service=git-receive-pack");
        let is_pack = req.method == "POST"
            && (endpoint == "git-upload-pack" || endpoint == "git-receive-pack")
            && query.is_empty()
            && req.headers.get("content-type").map(String::as_str)
                == Some(format!("application/x-{endpoint}-request").as_str());
        if (!is_adv && !is_pack) || clone_identity(&physical).is_none() {
            refuse(&mut stream, 404, "no Git endpoint for this clone").await;
            return;
        }
        if req
            .headers
            .get("expect")
            .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
        {
            let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await;
            let _ = stream.flush().await;
        }
        let _live_guard = LiveGuard::new(Arc::clone(&live));
        match serve_git_stream(
            &req.method,
            &req.headers,
            &mut stream,
            req.leftover,
            &physical,
            endpoint,
            query,
        )
        .await
        {
            Ok(cgi) => {
                write_response(&mut stream, cgi.status, None, &cgi.headers, &cgi.body).await;
            }
            Err(e) if e.starts_with("HTTP 400:") => {
                refuse(&mut stream, 400, &e).await;
            }
            Err(e) => {
                refuse(&mut stream, 500, &e).await;
            }
        }
        return;
    }

    refuse(&mut stream, 404, &format!("no route {} {path}", req.method)).await;
}

/// Start the loopback WSL HTTP/1.1 service on `127.0.0.1:<port>`.
/// Fails immediately if the bearer token is blank or unreadable.
pub async fn start_service(cfg: ServiceConfig) -> Result<RunningService, String> {
    let first = (cfg.read_token)()?;
    if first.trim().is_empty() {
        return Err("swarm: the service token is empty — run swarm service install".to_string());
    }
    let listener = TcpListener::bind(("127.0.0.1", cfg.port))
        .await
        .map_err(|e| format!("bind 127.0.0.1:{}: {e}", cfg.port))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {e}"))?;
    let bound_port = addr.port();
    let shared = Arc::new(cfg);
    let live = Arc::new(AtomicUsize::new(0));
    let conn_sem = Arc::new(tokio::sync::Semaphore::new(64));
    let (shutdown_tx, mut shutdown_rx) = oneshot::channel::<()>();

    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _)) = accepted else { continue };
                    let Ok(permit) = Arc::clone(&conn_sem).acquire_owned().await else { break };
                    let cfg_c = Arc::clone(&shared);
                    let live_c = Arc::clone(&live);
                    tokio::spawn(async move {
                        let _permit = permit;
                        handle_connection(stream, bound_port, cfg_c, live_c).await;
                    });
                }
            }
        }
    });

    Ok(RunningService {
        addr,
        shutdown_tx: Some(shutdown_tx),
    })
}
