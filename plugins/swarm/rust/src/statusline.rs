use std::collections::HashMap;
use std::fs;
use std::io::{self, IsTerminal, Read};
use std::path::Path;

use serde_json::Value;

use crate::config::runs_key_for;
use crate::jsonl::parse_json_lines;
use crate::config::DEFAULT_HEARTBEAT_MS;
use crate::registry::cmp_utf16;
use crate::runlog::{read_roots, read_run, run_liveness_at};
use crate::text::format_tokens;
use crate::tokens::{Tokens, work_tokens};

pub const QUIET_FLAG_MS: i64 = 5 * 60 * 1000;

#[derive(Debug, Clone, Default)]
pub struct SessionInfo {
    pub session_id: Option<String>,
    pub cwd: Option<String>,
}

impl SessionInfo {
    pub fn from_json(text: &str) -> Self {
        let Ok(val) = serde_json::from_str::<Value>(text) else {
            return Self::default();
        };
        let session_id = val
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let cwd = val
            .get("workspace")
            .and_then(|w| w.get("current_dir"))
            .and_then(Value::as_str)
            .or_else(|| val.get("cwd").and_then(Value::as_str))
            .map(str::to_string);
        Self { session_id, cwd }
    }

    pub fn from_stdin() -> Self {
        if io::stdin().is_terminal() {
            return Self::default();
        }
        let mut buf = String::new();
        if io::stdin().read_to_string(&mut buf).is_err() {
            return Self::default();
        }
        Self::from_json(&buf)
    }
}

pub struct LiveRun {
    pub run: String,
    pub ok: usize,
    pub failed: usize,
    pub total: usize,
    pub running: Vec<String>,
    pub quiet: i64,
    pub model: HashMap<String, String>,
    pub leaf_tokens: HashMap<String, u64>,
    pub tokens: u64,
    pub mine: bool,
}

pub fn identity_label(model: &str) -> String {
    model.strip_suffix(":cloud").unwrap_or(model).to_string()
}

pub fn run_meta(log_path: &Path) -> (u64, Option<String>) {
    let Ok(content) = fs::read_to_string(log_path) else {
        return (0, None);
    };
    let mut latest: HashMap<String, Tokens> = HashMap::new();
    let mut launcher: Option<String> = None;
    for entry in parse_json_lines(&content) {
        if let (Some(id), Some(tok)) = (
            entry.get("id").and_then(Value::as_str),
            entry.get("tokens").and_then(Tokens::from_value),
        ) {
            latest.insert(id.to_string(), tok);
        }
        if entry.get("event").and_then(Value::as_str) == Some("run-start") {
            launcher = entry
                .get("launcher")
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    let total: u64 = latest.values().map(|t| t.work()).sum();
    (total, launcher)
}

fn list_dir_names(p: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(p) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .collect()
}

pub fn live_runs(home: &Path, now: i64, session: &SessionInfo) -> Vec<LiveRun> {
    let mut out = Vec::new();
    let sid = session.session_id.as_deref();
    let cwd_enc = runs_key_for(session.cwd.as_deref().unwrap_or(""));

    for runs_root in read_roots(home) {
        for cwd_dir in list_dir_names(&runs_root) {
            let enc_path = runs_root.join(&cwd_dir);
            for run in list_dir_names(&enc_path) {
                let rd = enc_path.join(&run);
                let liveness = run_liveness_at(&rd, now, DEFAULT_HEARTBEAT_MS);
                if liveness.is_resolved() {
                    continue;
                }
                let Some(rr) = read_run(&rd, now, DEFAULT_HEARTBEAT_MS) else {
                    continue;
                };
                if rr.digest_path.is_some() {
                    continue;
                }
                let mut running = Vec::new();
                let mut ok = 0usize;
                let mut failed = 0usize;
                let mut quiet = 0i64;
                let mut model = HashMap::new();
                let mut leaf_tokens = HashMap::new();
                for t in &rr.tasks {
                    let is_running = t.state.is_running();
                    if is_running {
                        running.push(t.id.clone());
                    }
                    model.insert(t.id.clone(), identity_label(&t.model));
                    leaf_tokens.insert(t.id.clone(), work_tokens(t.tokens));
                    if t.state.is_settled_ok() {
                        ok += 1;
                    } else if matches!(
                        t.state,
                        crate::task_state::TaskState::Failed
                            | crate::task_state::TaskState::FailedTimeout
                            | crate::task_state::TaskState::FailedStopped
                            | crate::task_state::TaskState::Blocked
                    ) {
                        failed += 1;
                    }
                    if is_running {
                        if let Some(q) = t.quiet_ms {
                            if q > quiet {
                                quiet = q;
                            }
                        }
                    }
                }
                let total = rr.tasks.len();
                let (tokens, launcher) = run_meta(&rd.join("run.log"));
                let mine = sid.is_none()
                    || launcher.as_deref() == sid
                    || (launcher.is_none() && cwd_dir == cwd_enc);
                out.push(LiveRun {
                    run,
                    ok,
                    failed,
                    total,
                    running,
                    quiet,
                    model,
                    leaf_tokens,
                    tokens,
                    mine,
                });
            }
        }
    }
    out
}

pub fn render(home: &Path, now: i64, session: &SessionInfo) -> String {
    const G: &str = "\x1b[32m";
    const Y: &str = "\x1b[33m";
    const D: &str = "\x1b[2m";
    const X: &str = "\x1b[0m";
    const INV: &str = "\x1b[48;2;0;204;204;30m";
    const BLUE: &str = "\x1b[38;2;0;204;204m";

    let mut runs: Vec<LiveRun> = live_runs(home, now, session)
        .into_iter()
        .filter(|r| r.mine)
        .collect();
    if runs.is_empty() {
        return String::new();
    }
    runs.sort_by(|a, b| cmp_utf16(&a.run, &b.run));

    let mut parts = Vec::with_capacity(runs.len());
    let mut stalest: Option<(String, i64)> = None;

    for r in &runs {
        let short = r
            .run
            .replace("scenario-", "")
            .replace("-impl-1", "")
            .replace("-1", "");
        let (sym, col) = if r.ok == r.total {
            ("✓", G)
        } else if !r.running.is_empty() {
            ("◐", BLUE)
        } else {
            ("○", BLUE)
        };
        let deepest = if let Some(first) = r.running.first() {
            let mut best = first;
            let mut best_tok = r.leaf_tokens.get(best).copied().unwrap_or(0);
            for id in r.running.iter().skip(1) {
                let tok = r.leaf_tokens.get(id).copied().unwrap_or(0);
                if tok > best_tok {
                    best = id;
                    best_tok = tok;
                }
            }
            r.model.get(best).cloned().unwrap_or_default()
        } else {
            String::new()
        };
        let agents = if !deepest.is_empty() && r.running.len() > 1 {
            format!("{deepest} (+{} more)", r.running.len() - 1)
        } else {
            deepest
        };
        let tok_str = format_tokens(r.tokens);
        let tail = if agents.is_empty() {
            tok_str
        } else {
            format!("{agents} {tok_str}")
        };
        let mut part = format!("{short} {col}{}/{} {sym}{X}", r.ok, r.total);
        if r.failed > 0 {
            part.push_str(&format!(" {Y}✗{}{X}", r.failed));
        }
        if !tail.is_empty() {
            part.push_str(&format!(" {D}{tail}{X}"));
        }
        parts.push(part);

        if r.quiet > QUIET_FLAG_MS && stalest.as_ref().is_none_or(|(_, q)| r.quiet > *q) {
            let active = if r.running.is_empty() {
                "?".to_string()
            } else {
                r.running.join("/")
            };
            stalest = Some((format!("{short} {active}"), r.quiet));
        }
    }

    let sep = format!("{D} · {X}");
    let mut line = format!("{BLUE}swarm{X} {INV} {} {X}{sep}{}", runs.len(), parts.join(&sep));
    if let Some((label, quiet)) = stalest {
        line.push_str(&format!("{sep}{Y}⚠ {label} quiet {}m{X}", quiet / 60_000));
    }
    line
}
