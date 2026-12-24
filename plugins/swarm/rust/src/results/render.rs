use serde_json::Value;
use std::fs;
use std::path::Path;

use crate::text::format_tokens;

pub use crate::results::closing_block::{format_closing, is_failed_state};

/// Paints the roster `status` prints while a run works. `run.log` is the run's one record of
/// state, so a paint re-reads it; a pass that changed nothing and is short of a heartbeat
/// paints nothing, which lets the caller paint once at the end of a pass.
pub struct RosterPrinter {
    painted_len: u64,
    painted_at_ms: i64,
    painted_text: Option<String>,
}

impl RosterPrinter {
    pub fn new() -> Self {
        Self {
            painted_len: 0,
            painted_at_ms: 0,
            painted_text: None,
        }
    }

    /// The roster text to print, or `None` when no leaf state changed since the last paint
    /// and no heartbeat is due.
    pub fn paint(
        &mut self,
        dir: &Path,
        now_ms: i64,
        quiet_warn_ms: i64,
        heartbeat_ms: i64,
    ) -> Option<String> {
        let log_len = fs::metadata(dir.join("run.log"))
            .map(|m| m.len())
            .unwrap_or(0);
        let heartbeat_due = self.painted_at_ms == 0 || now_ms - self.painted_at_ms >= heartbeat_ms;
        if log_len == self.painted_len && !heartbeat_due {
            return None;
        }
        let run = crate::runlog::read_run_with_quiet(dir, now_ms, quiet_warn_ms, heartbeat_ms)?;
        let text = render_read_run(&run, dir, now_ms, quiet_warn_ms);
        self.painted_len = log_len;
        self.painted_at_ms = now_ms;
        if self.painted_text.as_deref() == Some(text.as_str()) {
            return None;
        }
        self.painted_text = Some(text.clone());
        Some(text)
    }

    /// Paint to standard output, as the run's stdout contract promises.
    pub fn print(
        &mut self,
        dir: &Path,
        now_ms: i64,
        quiet_warn_ms: i64,
        heartbeat_ms: i64,
    ) -> bool {
        let Some(text) = self.paint(dir, now_ms, quiet_warn_ms, heartbeat_ms) else {
            return false;
        };
        crate::ui::out(&text);
        true
    }
}

impl Default for RosterPrinter {
    fn default() -> Self {
        Self::new()
    }
}

/// Format a compact duration (`1.2s`, `3m12s`) matching `src/results-render.mjs`.
pub fn format_duration_ms(ms: u64) -> String {
    if ms < 1_000 {
        return format!("{ms}ms");
    }
    let secs = ms / 1_000;
    if secs < 60 {
        return format!("{:.1}s", (ms as f64) / 1_000.0);
    }
    let mins = secs / 60;
    let rem = secs % 60;
    format!("{mins}m{rem:02}s")
}

/// Render a single task status row for closing blocks and `swarm status`.
pub fn render_status_row(task: &Value) -> String {
    let id = task.get("id").and_then(Value::as_str).unwrap_or("?");
    let state = task.get("state").and_then(Value::as_str).unwrap_or("unknown");
    let model = task
        .get("realModel")
        .or_else(|| task.get("model"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let dur = task
        .get("durationMs")
        .and_then(Value::as_u64)
        .map(format_duration_ms)
        .unwrap_or_default();
    let tok_total = task
        .get("tokens")
        .and_then(crate::tokens::Tokens::from_value)
        .map(|t| format_tokens(t.work()))
        .unwrap_or_default();
    let cost = task
        .get("costUsd")
        .and_then(Value::as_f64)
        .filter(|c| *c > 0.0)
        .map(|c| format!("${c:.2}"))
        .unwrap_or_default();

    let mut meta = Vec::new();
    if !model.is_empty() {
        meta.push(model.to_string());
    }
    if !dur.is_empty() {
        meta.push(dur);
    }
    if !tok_total.is_empty() {
        meta.push(format!("{tok_total} tok"));
    }
    if !cost.is_empty() {
        meta.push(cost);
    }
    if meta.is_empty() {
        format!("  {id}: {state}")
    } else {
        format!("  {id}: {state} ({})", meta.join(" · "))
    }
}

/// Format the report provenance footnote (`src/results-render.mjs:renderProvenance`).
pub fn render_provenance_footnote(summary: &Value) -> String {
    let mut lines = vec!["---".to_string(), String::new()];
    if let Some(truncs) = summary.get("truncations").and_then(Value::as_array) {
        for tr in truncs {
            let id = tr.get("id").and_then(Value::as_str).unwrap_or("?");
            let kept = tr
                .get("kept")
                .or_else(|| tr.get("selected"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let total = tr.get("total").and_then(Value::as_u64).unwrap_or(0);
            lines.push(format!("- **Truncated**: `{id}` kept {kept} of {total} items"));
        }
        if !truncs.is_empty() {
            lines.push(String::new());
        }
    }
    let mut parts = Vec::new();
    if let Some(tasks) = summary.get("tasks").and_then(Value::as_array) {
        for t in tasks {
            let id = t.get("id").and_then(Value::as_str).unwrap_or("?");
            let model = t
                .get("realModel")
                .or_else(|| t.get("model"))
                .and_then(Value::as_str)
                .unwrap_or("compute");
            let prov = t.get("provider").and_then(Value::as_str).unwrap_or("");
            let label = if prov.is_empty() {
                model.to_string()
            } else {
                format!("{prov}/{model}")
            };
            parts.push(format!("{id} {label}"));
        }
    }
    lines.push(format!("*Run: {}*", parts.join(" · ")));
    lines.join("\n")
}

/// Render a `ReadRun` snapshot for `swarm status` and `swarm wait` — single renderer shared
/// across status, wait, and closing (`src/results-render.mjs:renderRun`).
pub fn render_read_run(
    run: &crate::runlog::ReadRun,
    results_dir: &std::path::Path,
    now_ms: i64,
    quiet_warn_ms: i64,
) -> String {
    let name = results_dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("run");
    let elapsed_ms = run
        .started_ms
        .map(|s| {
            let end = run
                .finished_ms
                .or(run.stopped_ms)
                .or(run.aborted_ms)
                .unwrap_or(now_ms);
            (end - s).max(0) as u64
        })
        .unwrap_or(0);
    let engine_dead = run.aborted_ms.is_some();
    let status_tag = if run.stopped_ms.is_some() {
        "stopped"
    } else if engine_dead {
        "engine dead"
    } else if run.finished_ms.is_some() {
        "finished"
    } else {
        "running"
    };
    let leaves: Vec<&crate::runlog::TaskRow> = run
        .tasks
        .iter()
        .filter(|t| t.kind != "agentless" || t.last_event_ms.is_some())
        .collect();
    let mut lines = vec![format!(
        "swarm · {name} · {} task(s) · {} · {status_tag}",
        leaves.len(),
        format_duration_ms(elapsed_ms),
    )];
    let mut ok_n = 0usize;
    let mut run_n = 0usize;
    let mut fail_n = 0usize;
    let mut pend_n = 0usize;
    let mut total_tok = 0u64;
    for t in &leaves {
        let (icon, dead_tag) = match t.state.as_str() {
            "ok" => {
                ok_n += 1;
                ("✓", "")
            }
            "running" | "retrying" if engine_dead => ("✗", "  [interrupted]"),
            "running" | "retrying" => {
                run_n += 1;
                ("◐", "")
            }
            s if is_failed_state(s) => {
                fail_n += 1;
                ("✗", "")
            }
            "skipped" => ("⊘", ""),
            _ => {
                pend_n += 1;
                ("·", "")
            }
        };
        let live = !engine_dead && matches!(t.state.as_str(), "running" | "retrying");
        let dur = t
            .started_ms
            .filter(|_| live)
            .map(|s| now_ms - s)
            .or(t.duration_ms)
            .map(|d| format_duration_ms(d.max(0) as u64))
            .unwrap_or_else(|| "—".to_string());
        let tok = t
            .tokens
            .map(|tk| {
                total_tok += tk.work();
                format_tokens(tk.work())
            })
            .unwrap_or_else(|| "—".to_string());
        let doing = match t.quiet_ms.filter(|q| live && *q >= quiet_warn_ms) {
            Some(q) => format!("  ⚠ quiet {}s", q / 1000),
            None => t
                .activity
                .as_ref()
                .filter(|_| live)
                .and_then(serde_json::Value::as_str)
                .map(|a| format!("  {a}"))
                .unwrap_or_default(),
        };
        lines.push(format!(
            "  {icon}  {:<24} {:<20} {:>6} {:>7}{doing}{dead_tag}",
            t.id, t.model, dur, tok
        ));
    }
    let mut counts = Vec::new();
    if ok_n > 0 {
        counts.push(format!("{ok_n} ok"));
    }
    if run_n > 0 {
        counts.push(format!("{run_n} running"));
    }
    if fail_n > 0 {
        counts.push(format!("{fail_n} failed"));
    }
    if pend_n > 0 {
        counts.push(format!("{pend_n} pending"));
    }
    if total_tok > 0 {
        counts.push(format!("{} tokens", format_tokens(total_tok)));
    }
    if !counts.is_empty() {
        lines.push(format!("  {}", counts.join(" · ")));
    }
    lines.push(format!("results: {}", results_dir.display()));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runlog::read_run_with_quiet;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn status_totals_leave_out_cached_reads() {
        let dir = swarm_temp_dir("render-work-").unwrap();
        let raw = [
            json!({"ts":"2026-12-20T00:00:00.000Z","event":"run-start","pid":11,"tasks":[{"id":"a","model":"m"}]}),
            json!({"ts":"2026-12-20T00:00:01.000Z","id":"a","state":"ok","durationMs":500,
                   "tokens":{"input":1000,"output":500,"cacheCreation":250,"cacheRead":9000}}),
        ]
        .map(|r| r.to_string())
        .join("\n")
            + "\n";
        fs::write(dir.join("run.log"), raw).unwrap();
        fs::write(dir.join("heartbeat"), "2026-12-20T00:00:04.000Z 11\n").unwrap();
        let now = crate::markers::parse_iso_ms("2026-12-20T00:00:05.000Z").unwrap();
        let run = read_run_with_quiet(&dir, now, 60_000, 15_000).expect("read_run");
        let out = render_read_run(&run, &dir, now, 60_000);
        assert!(out.contains("1.8k"), "work tokens are the headline:\n{out}");
        assert!(!out.contains("10.8k"), "cached reads stay out of the total:\n{out}");

        let tokens = json!({"input":1000,"output":500,"cacheCreation":250,"cacheRead":9000});
        let row = render_status_row(&json!({"id":"a","state":"ok","tokens":tokens}));
        assert!(row.contains("1.8k tok"), "got:\n{row}");
        assert!(!row.contains("10.8k"), "got:\n{row}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn is_failed_state_covers_all_non_ok_terminal_states() {
        for st in ["failed", "blocked", "quota", "rate-limited", "failed:timeout", "failed:stopped"] {
            assert!(is_failed_state(st), "{st} must be recognized as failed");
        }
        for st in ["ok", "skipped", "pending", "running", "retrying"] {
            assert!(!is_failed_state(st), "{st} must not be recognized as failed");
        }
    }

    #[test]
    fn render_read_run_shows_engine_dead_interrupted_and_tallies_failed_variants() {
        let tmp = swarm_temp_dir("render-dead-").unwrap();
        let run_dir = tmp.join("run-dead");
        fs::create_dir_all(&run_dir).unwrap();
        let run_log = [
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","pid":999999999,"tasks":[
                {"id":"t1","model":"sonnet","provider":"claude"},
                {"id":"t2","model":"sonnet","provider":"claude"}
            ]}).to_string(),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"t1","state":"running"}).to_string(),
            json!({"ts":"2026-12-20T00:00:03.000Z","id":"t2","state":"failed:timeout","durationMs":1000}).to_string(),
        ].join("\n") + "\n";
        fs::write(run_dir.join("run.log"), run_log).unwrap();

        let now = 1_797_800_000_000_i64;
        let run = read_run_with_quiet(&run_dir, now, 60_000, 15_000).expect("read_run");
        let out = render_read_run(&run, &run_dir, now, 60_000);
        assert!(out.contains("engine dead"), "got:\n{out}");
        assert!(out.contains("[interrupted]"), "got:\n{out}");
        assert!(out.contains("1 failed"), "got:\n{out}");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn render_read_run_shows_elapsed_and_activity_for_live_leaves() {
        let run_dir = swarm_temp_dir("render-live-").unwrap();
        let at = |s: u32| format!("2026-12-20T00:00:{s:02}.000Z");
        let run_log = [
            json!({"ts":at(0),"event":"run-start","pid":std::process::id(),"tasks":[
                {"id":"busy","model":"sonnet"}, {"id":"waiting","model":"sonnet"}, {"id":"silent","model":"sonnet"}
            ]}),
            json!({"ts":at(1),"id":"silent","state":"running"}),
            json!({"ts":at(2),"id":"waiting","state":"running"}),
            json!({"ts":at(3),"id":"waiting","state":"retrying"}),
            json!({"ts":at(3),"id":"waiting","event":"activity","activity":"retry 1/2 in 30s"}),
            json!({"ts":at(10),"id":"busy","state":"running"}),
            json!({"ts":at(30),"id":"busy","event":"activity","activity":"Read main.rs"}),
        ]
        .map(|r| r.to_string())
        .join("\n");
        let now = crate::markers::parse_iso_ms(&at(40)).unwrap();
        fs::write(run_dir.join("run.log"), run_log + "\n").unwrap();
        let mut run = read_run_with_quiet(&run_dir, now, 20_000, 15_000).expect("read_run");
        // No engine holds this fixture; the view under test is the one a live engine gives.
        run.aborted_ms = None;
        let out = render_read_run(&run, &run_dir, now, 20_000);
        let line = |id: &str| out.lines().find(|l| l.contains(id)).unwrap().to_string();
        assert!(line("busy").contains(&format_duration_ms(30_000)), "got:\n{out}");
        assert!(line("busy").contains("Read main.rs"), "got:\n{out}");
        assert!(line("waiting").contains("retry 1/2 in 30s"), "got:\n{out}");
        assert!(line("silent").contains("quiet 39s"), "got:\n{out}");
        let _ = fs::remove_dir_all(&run_dir);
    }
}
