use std::io::{self, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde_json::{Value, json};

use crate::http::{self, KEEP_ALIVE_TIMEOUT_SECS, MAX_KEEP_ALIVE_REQS, Response};
use crate::runlog;
use crate::serve::estate::{self, EstateCache};
use crate::serve::log::DaemonLog;
use crate::serve::model::ModelHost;
use crate::serve::routes::{RouteConfig, check_token, handle_request};
use crate::serve::routes_perf::PerfCache;
use crate::serve::serve_now_ms;

const MAX_CONNECTIONS: usize = 128;
const INITIAL_SCAN_WAIT: Duration = Duration::from_secs(15);
const SSE_HEARTBEAT: Duration = Duration::from_secs(5);

type SnapshotSlot = Arc<(Mutex<Option<Arc<Vec<Value>>>>, Condvar)>;

trait SseSink: Write + Send {}
impl<T: Write + Send> SseSink for T {}

struct ConnGuard {
    active: Arc<AtomicUsize>,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::SeqCst);
    }
}

struct SseClient {
    sink: Box<dyn SseSink>,
    _guard: ConnGuard,
}

struct SseHub {
    clients: Mutex<Vec<SseClient>>,
}

impl SseHub {
    fn new() -> Self {
        Self {
            clients: Mutex::new(Vec::new()),
        }
    }

    fn add(&self, sink: Box<dyn SseSink>, guard: ConnGuard) {
        if let Ok(mut list) = self.clients.lock() {
            list.push(SseClient {
                sink,
                _guard: guard,
            });
        }
    }

    fn broadcast_raw(&self, frame: &[u8]) {
        if let Ok(mut list) = self.clients.lock() {
            list.retain_mut(|client| {
                client
                    .sink
                    .write_all(frame)
                    .and_then(|_| client.sink.flush())
                    .is_ok()
            });
        }
    }

    fn broadcast_event(&self, event: &str, data: &Value) {
        let frame = format!(
            "event: {event}\ndata: {}\n\n",
            serde_json::to_string(data).unwrap_or_else(|_| "{}".to_string())
        );
        self.broadcast_raw(frame.as_bytes());
    }

    fn clear(&self) {
        if let Ok(mut list) = self.clients.lock() {
            list.clear();
        }
    }
}

pub struct ServerOptions {
    pub bind: String,
    pub port: u16,
    pub state_dir: PathBuf,
    pub poll_ms: u64,
    pub route_cfg: RouteConfig,
    pub tls: Option<Arc<ServerConfig>>,
    pub dlog: DaemonLog,
}

pub struct RunningServer {
    pub port: u16,
    handle: Option<thread::JoinHandle<()>>,
}

impl RunningServer {
    pub fn join(mut self) {
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

pub fn start_server(opts: ServerOptions, model: ModelHost) -> io::Result<RunningServer> {
    let listener = TcpListener::bind((opts.bind.as_str(), opts.port))?;
    let bound_port = listener.local_addr()?.port();
    listener.set_nonblocking(false)?;

    let active_conns = Arc::new(AtomicUsize::new(0));
    let hub = Arc::new(SseHub::new());
    let latest_rows: SnapshotSlot = Arc::new((Mutex::new(None), Condvar::new()));
    let perf_cache = Arc::new(PerfCache::new());
    let wake = Arc::new((Mutex::new(true), Condvar::new()));

    // Native Rust estate scan thread (replaces estate-worker.mjs).
    {
        let hub_es = Arc::clone(&hub);
        let rows_es = Arc::clone(&latest_rows);
        let wake_es = Arc::clone(&wake);
        let state_dir = opts.state_dir.clone();
        let heartbeat_ms = opts.route_cfg.heartbeat_ms;
        let quiet_warn_ms = opts.route_cfg.quiet_warn_ms;
        let cloud_suffix = opts.route_cfg.cloud_suffix.clone();
        let poll_dur = Duration::from_millis(opts.poll_ms.max(50));
        let model_es = model.clone();
        let dlog_es = opts.dlog.clone();
        thread::spawn(move || {
            let mut cache = EstateCache::new();
            let mut last_version = String::new();
            let mut last_mirror_err: Option<String> = None;
            loop {
                let mirror_err = match model_es.call("refresh_run_mirror", json!({})) {
                    Ok(v) => v.get("error").and_then(Value::as_str).map(str::to_string),
                    Err(e) => Some(e),
                };
                if let Some(ref err) = mirror_err {
                    if last_mirror_err.as_deref() != Some(err.as_str()) {
                        dlog_es.log("build-error", json!({ "msg": format!("WSL run mirror: {err}") }));
                    }
                }
                last_mirror_err = mirror_err;

                let deps = model_es.cost_deps(&cloud_suffix);
                let (rows, version) = estate::build_snapshot(
                    &state_dir,
                    &mut cache,
                    serve_now_ms(),
                    heartbeat_ms,
                    quiet_warn_ms,
                    &deps,
                );
                if version != last_version {
                    let changed = !last_version.is_empty();
                    last_version = version;
                    let (lock, cv) = &*rows_es;
                    if let Ok(mut slot) = lock.lock() {
                        *slot = Some(Arc::new(rows));
                        cv.notify_all();
                    }
                    if changed {
                        hub_es.broadcast_event("runs", &json!({}));
                    }
                }
                let (lock, cv) = &*wake_es;
                if let Ok(mut dirty) = lock.lock() {
                    if !*dirty {
                        let _ = cv.wait_timeout(dirty, poll_dur).map(|(mut g, _)| {
                            *g = false;
                        });
                    } else {
                        *dirty = false;
                    }
                }
            }
        });
    }

    // Heartbeat thread for SSE clients.
    {
        let hub_hb = Arc::clone(&hub);
        thread::spawn(move || loop {
            thread::sleep(SSE_HEARTBEAT);
            hub_hb.broadcast_raw(b": ping\n\n");
        });
    }

    // Filesystem watcher on output/ and legacy runs/ waking the native estate thread.
    let _watcher = start_watchers(&opts.state_dir, Arc::clone(&wake), opts.dlog.clone());

    let hub_accept = Arc::clone(&hub);
    let rows_accept = Arc::clone(&latest_rows);
    let perf_accept = Arc::clone(&perf_cache);
    let route_cfg = Arc::new(opts.route_cfg);
    let tls = opts.tls;
    let dlog = opts.dlog;

    let handle = thread::spawn(move || {
        let _keep_watcher = _watcher;
        for stream in listener.incoming() {
            let Ok(tcp) = stream else {
                continue;
            };
            let cur = active_conns.fetch_add(1, Ordering::SeqCst);
            if cur >= MAX_CONNECTIONS {
                active_conns.fetch_sub(1, Ordering::SeqCst);
                dlog.log("connection-cap", json!({ "max": MAX_CONNECTIONS }));
                drop(tcp);
                continue;
            }
            let guard = ConnGuard {
                active: Arc::clone(&active_conns),
            };
            let cfg = Arc::clone(&route_cfg);
            let model = model.clone();
            let hub = Arc::clone(&hub_accept);
            let rows = Arc::clone(&rows_accept);
            let perf = Arc::clone(&perf_accept);
            let tls = tls.clone();
            thread::spawn(move || {
                let _ = tcp.set_read_timeout(Some(Duration::from_secs(KEEP_ALIVE_TIMEOUT_SECS)));
                let _ = tcp.set_write_timeout(Some(Duration::from_secs(15)));
                if let Some(tls_cfg) = tls {
                    if let Ok(conn) = ServerConnection::new(tls_cfg) {
                        let stream = StreamOwned::new(conn, tcp);
                        serve_connection(stream, &cfg, &model, &hub, &rows, &perf, guard);
                    }
                } else {
                    serve_connection(tcp, &cfg, &model, &hub, &rows, &perf, guard);
                }
            });
        }
        hub_accept.clear();
        model.close();
    });

    Ok(RunningServer {
        port: bound_port,
        handle: Some(handle),
    })
}

fn await_snapshot(slot: &SnapshotSlot) -> Option<Arc<Vec<Value>>> {
    let (lock, cv) = &**slot;
    let mut guard = lock.lock().ok()?;
    if let Some(ref rows) = *guard {
        return Some(Arc::clone(rows));
    }
    let deadline = Instant::now() + INITIAL_SCAN_WAIT;
    while guard.is_none() {
        let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        let Ok((g, res)) = cv.wait_timeout(guard, rem) else {
            return None;
        };
        guard = g;
        if res.timed_out() {
            break;
        }
    }
    guard.as_ref().map(Arc::clone)
}

fn serve_connection<S: Read + Write + Send + 'static>(
    stream: S,
    cfg: &RouteConfig,
    model: &ModelHost,
    hub: &SseHub,
    latest_rows: &SnapshotSlot,
    perf_cache: &PerfCache,
    guard: ConnGuard,
) {
    let mut reader = BufReader::new(stream);
    for idx in 0..MAX_KEEP_ALIVE_REQS {
        let req = match http::read_request_buffered(&mut reader) {
            Ok(Some(r)) => r,
            Ok(None) => return,
            Err(e) => {
                if e.kind() == io::ErrorKind::InvalidData {
                    let _ = http::write_response(
                        reader.get_mut(),
                        &Response::json(400, &json!({ "error": "bad request" })),
                    );
                }
                return;
            }
        };
        if req.pathname == "/events" && req.method == "GET" {
            if let Some(resp) = check_token(&req, cfg) {
                let _ = http::write_response(reader.get_mut(), &resp);
                return;
            }
            let mut inner = reader.into_inner();
            if http::write_sse_headers(&mut inner).is_ok() {
                hub.add(Box::new(inner), guard);
            }
            return;
        }
        let snapshot_rows = if req.pathname == "/api/runs"
            && req.method == "GET"
            && check_token(&req, cfg).is_none()
        {
            await_snapshot(latest_rows)
        } else {
            None
        };
        let resp = handle_request(
            &req,
            cfg,
            model,
            snapshot_rows.as_deref().map(Vec::as_slice),
            perf_cache,
        );
        let keep_alive =
            resp.status < 400 && http::wants_keep_alive(&req) && idx + 1 < MAX_KEEP_ALIVE_REQS;
        if http::write_response_keep_alive(reader.get_mut(), &resp, keep_alive).is_err() {
            return;
        }
        if !keep_alive {
            return;
        }
    }
}

fn start_watchers(
    state_dir: &Path,
    wake: Arc<(Mutex<bool>, Condvar)>,
    dlog: DaemonLog,
) -> Option<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if res.is_ok() {
            let (lock, cv) = &*wake;
            if let Ok(mut dirty) = lock.lock() {
                *dirty = true;
                cv.notify_one();
            }
        }
    })
    .ok()?;
    for root in runlog::read_roots(state_dir) {
        if let Err(e) = watcher.watch(&root, RecursiveMode::Recursive) {
            dlog.log(
                "watch-error",
                json!({ "root": root.display().to_string(), "err": e.to_string() }),
            );
        }
    }
    Some(watcher)
}
