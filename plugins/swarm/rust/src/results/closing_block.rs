use serde_json::Value;

use crate::leaf_ids::DIGEST_ID;
use crate::results::render::render_status_row;
use crate::text::format_tokens;
use crate::usage::render::format_reset_time;

pub fn is_failed_state(st: &str) -> bool {
    matches!(st, "failed" | "blocked" | "quota" | "rate-limited") || st.starts_with("failed:")
}

fn tokens_line(summary: &Value) -> Option<String> {
    let tok = crate::tokens::Tokens::from_value(summary.get("totalTokens")?)?;
    if tok.work() == 0 {
        return None;
    }
    let input = tok.input + tok.cache_creation;
    let mut line = format!(
        "tokens: {} (input {} · output {}",
        format_tokens(tok.work()),
        format_tokens(input),
        format_tokens(tok.output)
    );
    if tok.cache_read > 0 {
        line.push_str(&format!(" · cache read {}", format_tokens(tok.cache_read)));
    }
    line.push(')');
    if let Some(cost) = summary
        .get("costText")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        line.push_str(&format!(" · {cost}"));
    }
    Some(line)
}

/// Which providers' meters stopped the run and when they reset. Each provider resets on its
/// own clock, so a time is shown beside the provider it belongs to.
fn quota_line(tasks: &[Value]) -> Option<String> {
    let quota: Vec<&Value> = tasks
        .iter()
        .filter(|t| t.get("state").and_then(Value::as_str) == Some("quota"))
        .collect();
    if quota.is_empty() {
        return None;
    }
    let mut providers: Vec<String> = Vec::new();
    let mut resets: Vec<(String, String, String)> = Vec::new();
    for t in &quota {
        let Some(provider) = t
            .get("provider")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if !providers.iter().any(|p| p == provider) {
            providers.push(provider.to_string());
        }
        if let Some(reset) = t
            .get("quotaResetsAt")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            && !resets.iter().any(|(p, r, _)| p == provider && r == reset)
        {
            let model = t.get("model").and_then(Value::as_str).unwrap_or("");
            resets.push((provider.to_string(), reset.to_string(), model.to_string()));
        }
    }
    let names = if providers.is_empty() {
        "provider".to_string()
    } else {
        providers.join(", ")
    };
    let mut line = format!(
        "quota: {} leaf(s) blocked by {names} usage limits",
        quota.len()
    );
    if !resets.is_empty() {
        let shown: Vec<String> = resets
            .iter()
            .map(|(provider, reset, model)| {
                let text = format_reset_time(Some(reset)).unwrap_or_else(|| reset.clone());
                // One provider with two resets has a limit per model, so name the model.
                if resets.iter().filter(|(p, _, _)| p == provider).count() > 1 {
                    format!("{text} ({provider} {model})")
                } else if providers.len() > 1 {
                    format!("{text} ({provider})")
                } else {
                    text
                }
            })
            .collect();
        line.push_str(&format!(" — re-run after {}", shown.join(", ")));
    }
    Some(line)
}

fn failed_tasks_line(tasks: &[Value]) -> Option<String> {
    let bad: Vec<&Value> = tasks
        .iter()
        .filter(|t| {
            let state = t.get("state").and_then(Value::as_str).unwrap_or("");
            !matches!(state, "ok" | "skipped")
                && t.get("id").and_then(Value::as_str) != Some(DIGEST_ID)
        })
        .collect();
    if bad.is_empty() {
        return None;
    }
    let names: Vec<String> = bad
        .iter()
        .map(|t| {
            let id = t.get("id").and_then(Value::as_str).unwrap_or("?");
            let class = t
                .get("failureClass")
                .and_then(Value::as_str)
                .or_else(|| t.get("state").and_then(Value::as_str))
                .unwrap_or("failed");
            format!("{id} [{class}]")
        })
        .collect();
    Some(format!("FAILED tasks: {}", names.join(", ")))
}

fn refutation_lines(summary: &Value) -> Vec<String> {
    summary
        .get("refutations")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|rf| {
                    let id = rf.get("id").and_then(Value::as_str).unwrap_or("?");
                    let refuted = rf.get("refuted").and_then(Value::as_u64).unwrap_or(0);
                    let total = rf.get("total").and_then(Value::as_u64).unwrap_or(0);
                    format!(
                        "⚠ {id}: {refuted} of {total} citations could not be verified against the source — the findings are KEPT and annotated; the verifier wave rules on them, not this gate"
                    )
                })
                .collect()
        })
        .unwrap_or_default()
}

fn gradeable_count(summary: &Value) -> Option<u64> {
    let value = summary.get("gradeable")?;
    value
        .as_u64()
        .or_else(|| value.get("count").and_then(Value::as_u64))
}

fn grade_footer(count: u64, results_dir: &str) -> String {
    let noun = if count == 1 {
        "result is"
    } else {
        "results are"
    };
    format!(
        "<IMPORTANT>{count} {noun} awaiting grading — you MUST always complete this step.</IMPORTANT>\n  swarm grade --init {results_dir}\n  Fill in every relevant capability and all universal aspects, then grade --file.\n  This is the only record of how these models performed; skipping it loses the\n  run's evidence."
    )
}

/// What a leaf was not shown: the tail of an inlined answer, or a fan-out's items past its cap.
pub fn cut_line(cut: &Value) -> String {
    let text = |key: &str| cut.get(key).and_then(Value::as_str).unwrap_or("?");
    let count = |key: &str| cut.get(key).and_then(Value::as_u64);
    let id = text("id");
    let kept = count("kept").or_else(|| count("selected")).unwrap_or(0);
    let total = count("total").unwrap_or(0);
    if cut.get("kind").and_then(Value::as_str) == Some("prompt") {
        let dep = text("depId");
        let token = cut.get("token").and_then(Value::as_str).map_or_else(|| format!("result:{dep}"), str::to_string);
        return format!(
            "{id}: {{{{{token}}}}} inlined {kept} of {total} chars — the rest was NOT seen by this leaf; use {{{{resultPath:{dep}}}}} to pass the whole result"
        );
    }
    format!("{id}: truncated to {kept} of {total} items (maxItems cap)")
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
        .filter(|t| {
            t.get("state")
                .and_then(Value::as_str)
                .is_some_and(is_failed_state)
        })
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
        format!(
            "swarm stopped ({reason}): {ok_count} ok, {fail_count} failed, {skip_count} skipped"
        )
    } else {
        format!("swarm complete: {ok_count} ok, {fail_count} failed, {skip_count} skipped")
    };
    lines.push(header);
    for t in tasks {
        lines.push(render_status_row(t));
    }
    lines.extend(refutation_lines(summary));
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
    if summary.get("reportMissing").and_then(Value::as_bool) == Some(true) {
        lines.push("report: NOT WRITTEN".to_string());
    }
    if let Some(err) = summary
        .get("pagesError")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        lines.push(format!("pages: NOT RENDERED ({err})"));
    }
    if let Some(gaps) = summary.get("coverageGaps").and_then(Value::as_array)
        && !gaps.is_empty()
    {
        lines.push("coverage gaps:".to_string());
        for g in gaps {
            let id = g.get("id").and_then(Value::as_str).unwrap_or("?");
            let st = g.get("status").and_then(Value::as_str).unwrap_or("");
            let req = g.get("required").and_then(Value::as_u64).unwrap_or(0);
            let read = g.get("read").and_then(Value::as_u64).unwrap_or(0);
            if st == "unparseable" {
                lines.push(format!("  - {id}: transcript could not be parsed"));
            } else if read == 0 && req > 0 {
                lines.push(format!("  - {id}: engaged with none (0/{req})"));
            } else {
                let missed: Vec<&str> = g
                    .get("missed")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                let preview = if missed.len() > 3 {
                    format!("{} +{} more", missed[..3].join(", "), missed.len() - 3)
                } else {
                    missed.join(", ")
                };
                lines.push(format!("  - {id}: {read}/{req} ({preview})"));
            }
        }
    }
    if let Some(line) = tokens_line(summary) {
        lines.push(line);
    }
    if let Some(line) = quota_line(tasks) {
        lines.push(line);
    }
    if let Some(line) = failed_tasks_line(tasks) {
        lines.push(line);
    }
    lines.push(format!("resultsDir: {results_dir}"));
    if let Some(count) = gradeable_count(summary)
        && count > 0
    {
        lines.push(grade_footer(count, results_dir));
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn closing_renders_report_missing_pages_error_coverage_gaps_and_failed_variants() {
        let summary = json!({
            "tasks": [
                { "id": "a", "state": "ok", "model": "sonnet", "durationMs": 1200 },
                { "id": "b", "state": "failed:stopped", "model": "sonnet", "durationMs": 500 },
                { "id": "c", "state": "quota", "model": "codex", "durationMs": 100 }
            ],
            "reportMissing": true,
            "pagesError": "disk full",
            "coverageGaps": [
                { "id": "a", "status": "incomplete", "required": 3, "read": 0, "missed": ["a.rs", "b.rs", "c.rs"] },
                { "id": "b", "status": "unparseable", "required": 1, "read": 0, "missed": ["d.rs"] }
            ]
        });
        let out = format_closing(&summary, "/tmp/run-1");
        assert!(out.contains("2 failed"), "got:\n{out}");
        assert!(out.contains("NOT WRITTEN"), "got:\n{out}");
        assert!(
            out.contains("NOT RENDERED") && out.contains("disk full"),
            "got:\n{out}"
        );
        assert!(out.contains("engaged with none"), "got:\n{out}");
        assert!(
            out.contains("transcript could not be parsed"),
            "got:\n{out}"
        );
    }

    #[test]
    fn two_reset_times_on_one_provider_are_both_shown() {
        let row = |id: &str, iso: &str| json!({ "id": id, "state": "quota", "provider": "claude", "model": format!("model-{id}"), "quotaResetsAt": iso });
        let (early, late) = ("2026-12-20T03:00:00.000Z", "2026-12-24T09:00:00.000Z");
        let line = quota_line(&[row("a", early), row("b", late), row("c", late)]).unwrap();
        for iso in [early, late] {
            let shown = format_reset_time(Some(iso)).unwrap();
            assert_eq!(line.matches(&shown).count(), 1, "{line}");
        }
        assert!(line.contains("model-a") && line.contains("model-b"), "which time is whose: {line}");
    }

    #[test]
    fn a_cut_names_the_spelling_the_prompt_used() {
        let cut = json!({ "kind": "prompt", "id": "r", "depId": "w", "token": "dep.w.output", "kept": 1, "total": 2 });
        assert!(cut_line(&cut).starts_with("r: {{dep.w.output}} inlined 1 of 2"), "{}", cut_line(&cut));
    }

    #[test]
    fn closing_block_reports_tokens_quota_failure_class_refutations_and_grading() {
        let iso = "2026-12-20T03:00:00.000Z";
        let summary = json!({
            "tasks": [
                { "id": "a", "state": "ok", "model": "sonnet" },
                { "id": "q", "state": "quota", "provider": "claude", "quotaResetsAt": iso },
                { "id": "f", "state": "failed", "failureClass": "rate-limited", "provider": "codex" },
                { "id": "__digest", "state": "failed" }
            ],
            "totalTokens": { "input": 1000, "output": 500, "cacheCreation": 250, "cacheRead": 9000 },
            "refutations": [{ "id": "v", "refuted": 2, "total": 3 }],
            "gradeable": 2
        });
        let out = format_closing(&summary, "/tmp/run-1");
        assert!(
            out.contains("tokens: 1.8k (input 1.3k · output 500 · cache read 9k)"),
            "got:\n{out}"
        );
        let reset = format_reset_time(Some(iso)).unwrap();
        assert!(
            out.contains(&format!(
                "quota: 1 leaf(s) blocked by claude usage limits — re-run after {reset}"
            )),
            "got:\n{out}"
        );
        assert!(
            out.contains("FAILED tasks: q [quota], f [rate-limited]"),
            "got:\n{out}"
        );
        assert!(
            !out.contains("__digest [failed]"),
            "the digest is not a failed leaf:\n{out}"
        );
        assert!(
            out.contains("v: 2 of 3 citations could not be verified"),
            "got:\n{out}"
        );
        assert!(
            out.contains("2 results are awaiting grading"),
            "got:\n{out}"
        );
        assert!(out.contains("swarm grade --init /tmp/run-1"), "got:\n{out}");
    }

    #[test]
    fn closing_block_leaves_out_sections_whose_fields_are_absent() {
        let summary = json!({ "tasks": [{ "id": "a", "state": "ok", "model": "sonnet" }] });
        let out = format_closing(&summary, "/tmp/run-2");
        for absent in [
            "tokens:",
            "quota:",
            "FAILED tasks:",
            "citations could not be verified",
            "awaiting grading",
        ] {
            assert!(!out.contains(absent), "{absent} must be left out:\n{out}");
        }
    }
}
