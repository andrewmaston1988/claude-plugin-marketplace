use serde_json::Value;

use crate::text::format_tokens;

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
        .map(|t| format_tokens(t.total()))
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

/// Render the closing summary block printed at the end of a run (`src/results-render.mjs`).
pub fn format_closing(summary: &Value, results_dir: &str) -> String {
    let mut lines = Vec::new();
    let tasks = summary
        .get("tasks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let ok_count = tasks
        .iter()
        .filter(|t| t.get("state").and_then(Value::as_str) == Some("ok"))
        .count();
    let fail_count = tasks
        .iter()
        .filter(|t| t.get("state").and_then(Value::as_str) == Some("failed"))
        .count();
    let skip_count = tasks
        .iter()
        .filter(|t| t.get("state").and_then(Value::as_str) == Some("skipped"))
        .count();

    let stopped = summary.get("stopped").and_then(Value::as_bool) == Some(true);
    let header = if stopped {
        let reason = summary
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("stopped");
        format!("swarm stopped ({reason}): {ok_count} ok, {fail_count} failed, {skip_count} skipped")
    } else {
        format!("swarm complete: {ok_count} ok, {fail_count} failed, {skip_count} skipped")
    };
    lines.push(header);
    for t in tasks {
        lines.push(render_status_row(t));
    }
    if let Some(kept) = summary.get("worktreesKept").and_then(Value::as_array)
        && !kept.is_empty()
    {
        lines.push(format!("worktrees kept ({}):", kept.len()));
        for wt in kept {
            let branch = wt.get("branch").and_then(Value::as_str).unwrap_or("?");
            let path = wt.get("path").and_then(Value::as_str).unwrap_or("?");
            lines.push(format!("  - {branch} ({path})"));
        }
    }
    match summary.get("digestFailed") {
        Some(Value::String(msg)) if !msg.is_empty() => {
            lines.push(format!("digest failed: {msg}"));
        }
        Some(Value::Bool(true)) => {
            lines.push("digest failed".to_string());
        }
        _ => {}
    }
    lines.push(format!("resultsDir: {results_dir}"));
    lines.join("\n")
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
