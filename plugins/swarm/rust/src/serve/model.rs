use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::node;
use crate::serve::log::DaemonLog;

const READY_TIMEOUT: Duration = Duration::from_secs(5);
const CALL_TIMEOUT: Duration = Duration::from_secs(15);

pub type SnapshotCallback = Arc<dyn Fn(String, Vec<Value>) + Send + Sync>;

struct Pending {
    done: Mutex<Option<Result<Value, String>>>,
    cv: Condvar,
}

struct Inner {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    ready: bool,
    closed: bool,
    backoff_ms: u64,
    next_spawn_at: Option<Instant>,
    pending: HashMap<u64, Arc<Pending>>,
}

#[derive(Clone)]
pub struct ModelHost {
    plugin_root: PathBuf,
    state_dir: PathBuf,
    dlog: DaemonLog,
    on_snapshot: Arc<Mutex<Option<SnapshotCallback>>>,
    next_id: Arc<AtomicU64>,
    call_lock: Arc<Mutex<()>>,
    inner: Arc<Mutex<Inner>>,
    ready_cv: Arc<Condvar>,
}

impl ModelHost {
    pub fn start(plugin_root: PathBuf, state_dir: PathBuf, dlog: DaemonLog) -> Self {
        let host = Self {
            plugin_root,
            state_dir,
            dlog,
            on_snapshot: Arc::new(Mutex::new(None)),
            next_id: Arc::new(AtomicU64::new(1)),
            call_lock: Arc::new(Mutex::new(())),
            inner: Arc::new(Mutex::new(Inner {
                child: None,
                stdin: None,
                ready: false,
                closed: false,
                backoff_ms: 1_000,
                next_spawn_at: None,
                pending: HashMap::new(),
            })),
            ready_cv: Arc::new(Condvar::new()),
        };
        host.spawn_process();
        host.wait_ready(READY_TIMEOUT);
        host
    }

    pub fn set_on_snapshot(&self, cb: SnapshotCallback) {
        if let Ok(mut slot) = self.on_snapshot.lock() {
            *slot = Some(cb);
        }
    }

    fn wait_ready(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        while !guard.ready && !guard.closed {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let Ok((g, res)) = self.ready_cv.wait_timeout(guard, rem) else {
                return false;
            };
            guard = g;
            if res.timed_out() {
                break;
            }
        }
        guard.ready
    }

    fn spawn_process(&self) {
        let script = self.plugin_root.join("scripts").join("serve-model.mjs");
        let state_env = crate::paths::state_env(&self.state_dir);
        let Some(node_bin) = node::resolve(&self.plugin_root, &self.state_dir, &state_env) else {
            self.dlog.log(
                "model-exit",
                json!({ "reason": "node 22+ not found for serve-model.mjs" }),
            );
            return;
        };
        let mut cmd = Command::new(node_bin);
        cmd.arg(&script)
            .env("SWARM_HOME", &self.state_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.dlog.log("model-exit", json!({ "reason": e.to_string() }));
                return;
            }
        };
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.child = Some(child);
            guard.stdin = stdin;
            guard.ready = false;
        }
        if let Some(err_stream) = stderr {
            let dlog = self.dlog.clone();
            thread::spawn(move || {
                let reader = BufReader::new(err_stream);
                for line in reader.lines().map_while(Result::ok) {
                    if !line.trim().is_empty() {
                        dlog.log("model", json!({ "msg": line }));
                    }
                }
            });
        }
        if let Some(out_stream) = stdout {
            let this = self.clone();
            thread::spawn(move || this.read_loop(out_stream));
        }
    }

    fn read_loop(&self, stdout: std::process::ChildStdout) {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if let Some(ev) = msg.get("event").and_then(Value::as_str) {
                match ev {
                    "ready" => {
                        if let Ok(mut guard) = self.inner.lock() {
                            guard.ready = true;
                            guard.backoff_ms = 1_000;
                        }
                        self.ready_cv.notify_all();
                    }
                    "snapshot" => {
                        let version = msg
                            .get("version")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let rows = msg
                            .get("rows")
                            .and_then(Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                        if let Ok(slot) = self.on_snapshot.lock() {
                            if let Some(cb) = slot.as_ref() {
                                cb(version, rows);
                            }
                        }
                    }
                    _ => {}
                }
                continue;
            }
            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                let pending = self
                    .inner
                    .lock()
                    .ok()
                    .and_then(|mut g| g.pending.remove(&id));
                if let Some(p) = pending {
                    let res = if msg.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                        Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                    } else {
                        Err(msg
                            .get("error")
                            .and_then(Value::as_str)
                            .unwrap_or("model host error")
                            .to_string())
                    };
                    if let Ok(mut done) = p.done.lock() {
                        *done = Some(res);
                    }
                    p.cv.notify_all();
                }
            }
        }
        self.handle_exit();
    }

    fn handle_exit(&self) {
        let (closed, backoff) = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.ready = false;
            guard.stdin = None;
            if let Some(mut c) = guard.child.take() {
                let _ = c.wait();
            }
            for (_, p) in guard.pending.drain() {
                if let Ok(mut done) = p.done.lock() {
                    *done = Some(Err("model host exited".to_string()));
                }
                p.cv.notify_all();
            }
            let b = guard.backoff_ms;
            guard.backoff_ms = (guard.backoff_ms * 2).min(30_000);
            guard.next_spawn_at = Some(Instant::now() + Duration::from_millis(b));
            (guard.closed, b)
        };
        if !closed {
            self.dlog.log("model-exit", json!({ "backoffMs": backoff }));
            let this = self.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(backoff));
                let should_spawn = this.inner.lock().map(|g| !g.closed && g.child.is_none()).unwrap_or(false);
                if should_spawn {
                    this.spawn_process();
                }
            });
        }
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let _serial = self.call_lock.lock().map_err(|_| "model lock poisoned".to_string())?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let pending = Arc::new(Pending {
            done: Mutex::new(None),
            cv: Condvar::new(),
        });
        let frame = serde_json::to_string(&json!({ "id": id, "method": method, "params": params }))
            .map_err(|e| e.to_string())?;

        {
            let mut guard = self.inner.lock().map_err(|_| "model lock poisoned".to_string())?;
            if guard.closed {
                return Err("model host closed".to_string());
            }
            if guard.stdin.is_none() {
                return Err("model host unavailable".to_string());
            }
            guard.pending.insert(id, Arc::clone(&pending));
            let write_res = {
                let stdin = guard.stdin.as_mut().unwrap();
                writeln!(stdin, "{frame}").and_then(|_| stdin.flush())
            };
            if let Err(e) = write_res {
                guard.pending.remove(&id);
                return Err(format!("model host write failed: {e}"));
            }
        }

        let deadline = Instant::now() + CALL_TIMEOUT;
        let mut done = pending.done.lock().map_err(|_| "pending lock poisoned".to_string())?;
        while done.is_none() {
            let Some(rem) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (g, res) = pending
                .cv
                .wait_timeout(done, rem)
                .map_err(|_| "pending wait failed".to_string())?;
            done = g;
            if res.timed_out() {
                break;
            }
        }
        if let Some(result) = done.take() {
            return result;
        }
        // Timed out — log and restart the wedged host.
        self.dlog.log("model-timeout", json!({ "method": method }));
        if let Ok(mut guard) = self.inner.lock() {
            guard.pending.remove(&id);
            if let Some(mut child) = guard.child.take() {
                let _ = child.kill();
            }
            guard.stdin = None;
            guard.ready = false;
        }
        Err(format!("model host timed out on {method}"))
    }

    pub fn close(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.closed = true;
            guard.stdin = None;
            if let Some(mut c) = guard.child.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
        self.ready_cv.notify_all();
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }
}
