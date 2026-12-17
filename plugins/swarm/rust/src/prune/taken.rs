use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use crate::config::runs_key_for;
use crate::fsx;
use crate::git::{git, is_ancestor, rev_parse_commit};
use crate::markers::{ms_to_iso, now_ms};
use crate::prune::landed::landed_on_default;
use crate::roots::normalize_for_compare;
use crate::runlog::read_roots;

const MAX_LOG_BYTES: u64 = 1024 * 1024;
static GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
pub struct TakenRecord {
    pub run: String,
    pub branch: String,
    pub lane_tip: String,
    pub repo: String,
    pub into: String,
    pub port_commit: String,
    pub into_tip: String,
    pub at: Option<String>,
}

impl TakenRecord {
    fn from_value(v: &Value) -> Option<Self> {
        let obj = v.as_object()?;
        let s = |k: &str| obj.get(k).and_then(Value::as_str).map(str::to_string);
        Some(Self {
            run: s("run")?,
            branch: s("branch")?,
            lane_tip: s("laneTip").unwrap_or_default(),
            repo: s("repo").unwrap_or_default(),
            into: s("into").unwrap_or_default(),
            port_commit: s("portCommit").unwrap_or_default(),
            into_tip: s("intoTip").unwrap_or_default(),
            at: s("at"),
        })
    }

    fn to_json(&self, default_at: &str) -> Value {
        json!({
            "run": self.run,
            "branch": self.branch,
            "laneTip": self.lane_tip,
            "repo": self.repo,
            "into": self.into,
            "portCommit": self.port_commit,
            "intoTip": self.into_tip,
            "at": self.at.as_deref().unwrap_or(default_at),
        })
    }
}

pub fn taken_log_path(home: &Path, toplevel: &str) -> PathBuf {
    home.join("taken")
        .join(format!("{}.jsonl", runs_key_for(toplevel)))
}

pub fn taken_key(run: &str, repo: &str, branch: &str) -> String {
    let norm_repo = if repo.is_empty() {
        String::new()
    } else {
        normalize_for_compare(repo)
    };
    format!("{run}\n{norm_repo}\n{branch}")
}

fn rotate_if_full(log_path: &Path) {
    let Ok(meta) = fs::metadata(log_path) else {
        return;
    };
    if meta.len() <= MAX_LOG_BYTES {
        return;
    }
    let seq = GENERATION.fetch_add(1, Ordering::Relaxed);
    let mut rotated = log_path.as_os_str().to_os_string();
    rotated.push(format!(".{}-{}-{seq}", now_ms(), process::id()));
    let _ = fs::rename(log_path, PathBuf::from(rotated));
}

pub fn append_taken(home: &Path, toplevel: &str, records: &[TakenRecord]) {
    if records.is_empty() {
        return;
    }
    let log_path = taken_log_path(home, toplevel);
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    rotate_if_full(&log_path);
    let at = ms_to_iso(now_ms());
    let mut text = String::new();
    for rec in records {
        text.push_str(&rec.to_json(&at).to_string());
        text.push('\n');
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = file.write_all(text.as_bytes());
    }
}

fn log_files(log_path: &Path) -> Vec<PathBuf> {
    let Some(dir) = log_path.parent() else {
        return vec![log_path.to_path_buf()];
    };
    let stem = format!(
        "{}.",
        log_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
    );
    let Ok(entries) = fs::read_dir(dir) else {
        return vec![log_path.to_path_buf()];
    };
    let mut rotated: Vec<(PathBuf, i64)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(&stem) {
            continue;
        }
        let p = entry.path();
        if let Some(mtime) = fsx::mtime_ms(&p) {
            rotated.push((p, mtime));
        }
    }
    rotated.sort_by_key(|(_, m)| *m);
    let mut out: Vec<PathBuf> = rotated.into_iter().map(|(p, _)| p).collect();
    out.push(log_path.to_path_buf());
    out
}

pub fn read_taken(home: &Path, toplevel: &str) -> HashMap<String, TakenRecord> {
    let log_path = taken_log_path(home, toplevel);
    let enc = runs_key_for(toplevel);
    let runs_roots: Vec<PathBuf> = read_roots(home).into_iter().map(|r| r.join(&enc)).collect();
    let mut alive: HashMap<String, bool> = HashMap::new();
    let mut out = HashMap::new();
    for file in log_files(&log_path) {
        let Ok(text) = fs::read_to_string(&file) else {
            continue;
        };
        for line in text.lines() {
            if line.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let Some(rec) = TakenRecord::from_value(&val) else {
                continue;
            };
            let is_alive = *alive
                .entry(rec.run.clone())
                .or_insert_with(|| runs_roots.iter().any(|r| r.join(&rec.run).exists()));
            if !is_alive {
                continue;
            }
            let k = taken_key(&rec.run, &rec.repo, &rec.branch);
            out.insert(k, rec);
        }
    }
    out
}

pub fn refresh_taken(
    home: &Path,
    toplevel: &str,
    into: &str,
    head: &str,
    known: &mut HashMap<String, TakenRecord>,
    deadline: Instant,
) {
    if into.is_empty() || head.is_empty() {
        return;
    }
    let repo = Path::new(toplevel);
    let snapshot: Vec<TakenRecord> = known.values().cloned().collect();
    let mut moved = Vec::new();
    for rec in snapshot {
        if rec.into != into || rec.into_tip == head {
            continue;
        }
        if Instant::now() >= deadline {
            break;
        }
        if is_ancestor(repo, &rec.into_tip, head) != Some(true) {
            continue;
        }
        let refreshed = TakenRecord {
            into_tip: head.to_string(),
            at: None,
            ..rec
        };
        let k = taken_key(&refreshed.run, &refreshed.repo, &refreshed.branch);
        known.insert(k, refreshed.clone());
        moved.push(refreshed);
    }
    append_taken(home, toplevel, &moved);
}

fn branch_tip(into: &str, repo: &Path) -> Option<String> {
    if let Some(sha) = rev_parse_commit(repo, &format!("refs/heads/{into}")) {
        return Some(sha);
    }
    let remotes = git(
        &["for-each-ref", "--format=%(refname)", "refs/remotes"],
        repo,
    );
    if remotes.status != Some(0) {
        return None;
    }
    let suffix = format!("/{into}");
    for refname in remotes.stdout_lines() {
        if refname.ends_with(&suffix) {
            if let Some(sha) = rev_parse_commit(repo, refname) {
                return Some(sha);
            }
        }
    }
    None
}

fn candidate_tip(record: &TakenRecord, repo: &Path) -> Option<String> {
    if let Some(tip) = branch_tip(&record.into, repo) {
        if is_ancestor(repo, &record.port_commit, &tip) == Some(true) {
            return Some(tip);
        }
    }
    rev_parse_commit(repo, &record.into_tip)
}

pub struct TakenVerdict {
    pub landed: bool,
    pub reason: String,
}

pub fn taken_verdict(
    record: &TakenRecord,
    lane_tip: Option<&str>,
    repo: &Path,
    bases: &[String],
) -> TakenVerdict {
    if record.into.is_empty() {
        return TakenVerdict {
            landed: false,
            reason: "no taken record".to_string(),
        };
    }
    let into = &record.into;
    if lane_tip != Some(record.lane_tip.as_str()) || lane_tip.is_none_or(str::is_empty) {
        return TakenVerdict {
            landed: false,
            reason: format!("taken into `{into}`, but the lane has moved since"),
        };
    }
    let Some(tip) = candidate_tip(record, repo) else {
        return TakenVerdict {
            landed: false,
            reason: format!("taken into `{into}`; the recorded tip is gone"),
        };
    };
    if !landed_on_default(&tip, repo, bases) {
        return TakenVerdict {
            landed: false,
            reason: format!("taken into `{into}`; `{into}` not landed yet"),
        };
    }
    TakenVerdict {
        landed: true,
        reason: format!("taken into `{into}`"),
    }
}
