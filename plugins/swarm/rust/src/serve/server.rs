use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde_json::{Value, json};

use crate::http::{self, Response};
use crate::serve::log::DaemonLog;
use crate::serve::model::ModelHost;
use crate::serve::routes::{RouteConfig, handle_request};

const MAX_CONNECTIONS: usize = 64;
const SSE_HEARTBEAT: Duration = Duration::from_secs(5);

trait SseSink: Write + Send {}
impl<T: Write + Send> SseSink for T {}

struct SseHub {
    clients: Mutex<Vec<Box<dyn SseSink>>>,
}

impl SseHub {
    fn new() -> Self {
        Self {
            clients: Mutex::new(Vec::new()),
        }
    }

    fn add(&self, sink: Box<dyn SseSink>) {
        if let Ok(mut list) = self.clients.lock() {
            list.push(sink);
        }
    }

    fn broadcast_raw(&self, frame: &[u8]) {
        if let Ok(mut list) = self.clients.lock() {
            list.retain_mut(|sink| sink.write_all(frame).and_then(|_| sink.flush()).is_ok());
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
    pub route_cfg: RouteConfig,
    pub tls: Option<Arc<ServerConfig>>,
    pub dlog: DaemonLog,
}

pub struct RunningServer {
    pub port: u16,
    stop: Arc<AtomicBool>,
    hub: Arc<SseHub>,
    handle: Option<thread::JoinHandle<()>>,
}

impl RunningServer {
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.hub.clear();
        let _ = TcpStream::connect(("127.0.0.1", self.port));
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }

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

    let stop = Arc::new(AtomicBool::new(false));
    let active_conns = Arc::new(AtomicUsize::new(0));
    let hub = Arc::new(SseHub::new());
    let latest_rows: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));

    {
        let hub_cb = Arc::clone(&hub);
        let rows_cb = Arc::clone(&latest_rows);
        model.set_on_snapshot(Arc::new(move |_ver, rows| {
            if let Ok(mut slot) = rows_cb.lock() {
                *slot = rows;
            }
            hub_cb.broadcast_event("runs", &json!({}));
        }));
    }

    // Heartbeat thread for SSE clients.
    {
        let stop_hb = Arc::clone(&stop);
        let hub_hb = Arc::clone(&hub);
        thread::spawn(move || {
            while !stop_hb.load(Ordering::SeqCst) {
                thread::sleep(SSE_HEARTBEAT);
                if stop_hb.load(Ordering::SeqCst) {
                    break;
                }
                hub_hb.broadcast_raw(b": ping\n\n");
            }
        });
    }

    // Filesystem watcher on output/ and legacy runs/ triggering model refresh.
    let _watcher = start_watchers(&opts.state_dir, model.clone(), opts.dlog.clone());

    let stop_accept = Arc::clone(&stop);
    let hub_accept = Arc::clone(&hub);
    let rows_accept = Arc::clone(&latest_rows);
    let route_cfg = Arc::new(opts.route_cfg);
    let tls = opts.tls;
    let dlog = opts.dlog;

    let handle = thread::spawn(move || {
        // Keep `_watcher` alive for the server's lifetime.
        let _keep_watcher = _watcher;
        for stream in listener.incoming() {
            if stop_accept.load(Ordering::SeqCst) {
                break;
            }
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
            let conns = Arc::clone(&active_conns);
            let cfg = Arc::clone(&route_cfg);
            let model = model.clone();
            let hub = Arc::clone(&hub_accept);
            let rows = Arc::clone(&rows_accept);
            let tls = tls.clone();
            thread::spawn(move || {
                let _ = tcp.set_read_timeout(Some(Duration::from_secs(10)));
                let _ = tcp.set_write_timeout(Some(Duration::from_secs(15)));
                if let Some(tls_cfg) = tls {
                    if let Ok(conn) = ServerConnection::new(tls_cfg) {
                        let stream = StreamOwned::new(conn, tcp);
                        serve_connection(stream, &cfg, &model, &hub, &rows);
                    }
                } else {
                    serve_connection(tcp, &cfg, &model, &hub, &rows);
                }
                conns.fetch_sub(1, Ordering::SeqCst);
            });
        }
        model.close();
    });

    Ok(RunningServer {
        port: bound_port,
        stop,
        hub,
        handle: Some(handle),
    })
}

fn serve_connection<S: Read + Write + Send + 'static>(
    mut stream: S,
    cfg: &RouteConfig,
    model: &ModelHost,
    hub: &SseHub,
    latest_rows: &Mutex<Vec<Value>>,
) {
    let req = match http::read_request(&mut stream) {
        Ok(Some(r)) => r,
        Ok(None) => return,
        Err(_) => {
            let _ = http::write_response(&mut stream, &Response::json(400, &json!({ "error": "bad request" })));
            return;
        }
    };
    if req.pathname == "/events" && req.method == "GET" {
        if let Some(tok) = cfg.token.as_deref().filter(|t| !t.is_empty()) {
            if req.query_get("t") != Some(tok) {
                let _ = http::write_response(&mut stream, &Response::json(401, &json!({ "error": "token" })));
                return;
            }
        }
        if http::write_sse_headers(&mut stream).is_ok() {
            hub.add(Box::new(stream));
        }
        return;
    }
    let snapshot_rows = latest_rows.lock().map(|g| g.clone()).unwrap_or_default();
    let resp = handle_request(&req, cfg, model, &snapshot_rows);
    let _ = http::write_response(&mut stream, &resp);
}

fn start_watchers(
    state_dir: &Path,
    model: ModelHost,
    dlog: DaemonLog,
) -> Option<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |res: Result<Event, notify::Error>| {
        if res.is_ok() {
            let _ = model.call("refresh", json!({}));
        }
    })
    .ok()?;
    for sub in ["output", "runs"] {
        let root = state_dir.join(sub);
        if root.is_dir() {
            if let Err(e) = watcher.watch(&root, RecursiveMode::Recursive) {
                dlog.log("watch-error", json!({ "root": root.display().to_string(), "err": e.to_string() }));
            }
        }
    }
    Some(watcher)
}
