use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

use crate::citations::{
    annotate_citations, citation_error_lines, citation_paths, extract_schema_citations,
    verify_citations,
};
use crate::clock;
use crate::coverage::coverage_retry_block_for;
use crate::governance::GovernanceIo;
use crate::io::Io;
use crate::results::log::append_run_log;
use crate::results::store::transcript_path;
use crate::scheduler::check_run::{CHECK_DEADLINE_MS, CheckOutcome, run_check};
use crate::scheduler::reask::parse_json_detailed;
use crate::scheduler::run_task::{TaskRunResult, run_task};

pub use crate::contracts::CONTRACT_CHECK_REASKS;
pub use crate::scheduler::contract_eval::{
    CitationEval, SchemaEval, build_schema_correction, evaluate_citations, evaluate_coverage,
    evaluate_coverage_for, evaluate_schema,
};
pub const CONTRACT_SCHEMA_REASKS: usize = 3;
pub const CONTRACT_COVERAGE_REASKS: usize = 4;

pub(crate) fn merge_reask(cur: &TaskRunResult, next: &TaskRunResult) -> TaskRunResult {
    let mut combined = cur.clone();
    combined.duration_ms = cur.duration_ms.saturating_add(next.duration_ms);
    combined.tokens = cur.tokens.add(next.tokens);
    if cur.cost_usd.is_some() || next.cost_usd.is_some() {
        combined.cost_usd = Some(cur.cost_usd.unwrap_or(0.0) + next.cost_usd.unwrap_or(0.0));
    }
    if cur.num_turns.is_some() || next.num_turns.is_some() {
        combined.num_turns = Some(cur.num_turns.unwrap_or(0) + next.num_turns.unwrap_or(0));
    }
    if next.session_id.is_some() {
        combined.session_id = next.session_id.clone();
    }
    combined.quota_hit = next.quota_hit;
    combined.quota_resets_at = next.quota_resets_at.clone();
    combined.rate_limited = next.rate_limited;
    combined
}

#[allow(clippy::too_many_arguments)]
pub async fn reask_leaf(
    base_task: &Value,
    cur: &TaskRunResult,
    prompt: &str,
    cfg: &Value,
    io: &Io,
    plugin_root: &Path,
    results_dir: &Path,
    governance_io: &GovernanceIo<'_>,
    cancelled: Option<Arc<AtomicBool>>,
) -> (TaskRunResult, TaskRunResult) {
    let mut reask_task = base_task.clone();
    reask_task["resume"] = json!(cur.session_id.as_deref().unwrap_or(""));
    let next = run_task(
        &reask_task,
        prompt,
        cfg,
        io,
        plugin_root,
        results_dir,
        governance_io,
        cancelled,
    )
    .await;
    let combined = merge_reask(cur, &next);
    (next, combined)
}

fn revalidate_schema_if_present(cur: &mut TaskRunResult, task: &Value) {
    if let Some(schema) = task.get("returns").filter(|v| !v.is_null()) {
        let eval = evaluate_schema(&cur.output, schema);
        if eval.valid {
            cur.output_json = eval.parsed;
        } else {
            cur.ok = false;
            cur.raw_output = Some(cur.output.clone());
            cur.error_code = Some("schema".to_string());
            cur.output = format!("schema validation failed: {}", eval.errors.join("; "));
        }
    }
}

/// Run the ordered leaf contract: schema -> citations -> coverage -> check.
#[allow(clippy::too_many_arguments)]
pub async fn run_leaf_contracts(
    cur: &mut TaskRunResult,
    task_id: &str,
    effective_task: &Value,
    task_cwd: &Path,
    cfg: &Value,
    io: &Io,
    plugin_root: &Path,
    results_dir: &Path,
    governance_io: &GovernanceIo<'_>,
    cancelled: &Option<Arc<AtomicBool>>,
) {
    if cur.ok
        && let Some(schema) = effective_task.get("returns").filter(|v| !v.is_null()).cloned()
    {
        let mut eval = evaluate_schema(&cur.output, &schema);
        let mut attempts = 0usize;
        while !eval.valid && attempts < CONTRACT_SCHEMA_REASKS && cur.session_id.is_some() {
            attempts += 1;
            let corr = build_schema_correction(&eval.errors);
            let (next, combined) = reask_leaf(
                effective_task,
                cur,
                &corr,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            *cur = combined;
            if next.ok {
                cur.output = next.output;
                eval = evaluate_schema(&cur.output, &schema);
            } else {
                break;
            }
        }
        if eval.valid {
            cur.output_json = eval.parsed;
        } else {
            cur.ok = false;
            cur.raw_output = Some(cur.output.clone());
            cur.error_code = Some("schema".to_string());
            cur.output = format!("schema validation failed: {}", eval.errors.join("; "));
        }
    }

    let verify_cites_enabled = effective_task
        .get("verifyCitations")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let schema_opt = effective_task
        .get("returns")
        .filter(|v| !v.is_null())
        .cloned();
    if cur.ok
        && verify_cites_enabled
        && let Some(ref schema) = schema_opt
        && !citation_paths(schema, "output").is_empty()
        && cur.output_json.is_some()
    {
        let orig_cwd = effective_task
            .get("originalCwd")
            .and_then(Value::as_str)
            .map(Path::new);
        let cwds: Vec<&Path> = match orig_cwd {
            Some(orig) => vec![task_cwd, orig],
            None => vec![task_cwd],
        };
        let mut cite_res = verify_citations(
            &extract_schema_citations(cur.output_json.as_ref().unwrap(), schema, "output"),
            &cwds,
        );
        if !cite_res.refuted.is_empty() && cur.session_id.is_some() {
            let lines = citation_error_lines(&cite_res.refuted);
            let corr = format!(
                "Some citations in your output could not be verified:\n  - {}\nRe-check the files and return ONLY valid JSON matching the schema with corrected citations or withdrawn claims.",
                lines.join("\n  - ")
            );
            let (next, combined) = reask_leaf(
                effective_task,
                cur,
                &corr,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            *cur = combined;
            if next.ok {
                let reeval = evaluate_schema(&next.output, schema);
                if reeval.valid
                    && let Some(parsed) = reeval.parsed
                {
                    cur.output = next.output;
                    cur.output_json = Some(parsed);
                    cite_res = verify_citations(
                        &extract_schema_citations(
                            cur.output_json.as_ref().unwrap(),
                            schema,
                            "output",
                        ),
                        &cwds,
                    );
                }
            }
        }
        if let Some(ref mut oj) = cur.output_json {
            annotate_citations(oj, schema, &cite_res.verdicts);
        }
        cur.citations = Some(cite_res.to_stamp());
        let _ = append_run_log(
            results_dir,
            &json!({
                "ts": clock::ms_to_iso(clock::now_ms()),
                "event": "citations",
                "id": task_id,
                "checked": cite_res.checked,
                "drifted": cite_res.drifted.len(),
                "refuted": cite_res.refuted.len(),
            }),
        );
    }

    if cur.ok
        && let Some(raw_must_read) = effective_task.get("mustRead").and_then(Value::as_array)
        && !raw_must_read.is_empty()
    {
        let resolved_must_read: Vec<Value> = raw_must_read
            .iter()
            .map(|entry| expand_must_read_entry(entry, results_dir))
            .collect();
        let must_read = &resolved_must_read;
        let runner = cur
            .runner
            .as_deref()
            .or_else(|| effective_task.get("runner").and_then(Value::as_str))
            .unwrap_or("claude")
            .to_string();
        let mut attempts = 0usize;
        let mut final_report = None;
        loop {
            let tx =
                std::fs::read_to_string(transcript_path(results_dir, task_id)).unwrap_or_default();
            let cov = evaluate_coverage_for(must_read, &tx, &runner, task_cwd);
            if cov.missed_items == 0
                || attempts >= CONTRACT_COVERAGE_REASKS
                || cur.session_id.is_none()
            {
                let stamp = cov.to_stamp();
                cur.coverage = Some(stamp.clone());
                let _ = append_run_log(
                    results_dir,
                    &json!({
                        "ts": clock::ms_to_iso(clock::now_ms()),
                        "event": "coverage",
                        "id": task_id,
                        "coverage": stamp,
                    }),
                );
                final_report = Some(cov);
                break;
            }
            attempts += 1;
            let retry_msg = coverage_retry_block_for(&cov, &runner);
            let (next, combined) = reask_leaf(
                effective_task,
                cur,
                &retry_msg,
                cfg,
                io,
                plugin_root,
                results_dir,
                governance_io,
                cancelled.clone(),
            )
            .await;
            *cur = combined;
            if next.ok {
                cur.output = next.output;
                revalidate_schema_if_present(cur, effective_task);
                if !cur.ok {
                    break;
                }
            } else {
                break;
            }
        }
        // A leaf that engaged with none of the files it could have read never did the task:
        // a partial read is a warning, and an unreadable transcript is the engine's gap.
        if let Some(cov) = final_report
            && cov.status == "incomplete"
            && !cov.gaps.is_empty()
            && cov.credited_lines == 0
        {
            cur.raw_output = Some(cur.output.clone());
            cur.ok = false;
            cur.error_code = Some("coverage".to_string());
            cur.output = coverage_retry_block_for(&cov, &runner);
        }
    }

    if cur.ok
        && let Some(check_arr) = effective_task.get("check").and_then(Value::as_array)
    {
        let check_argv: Vec<String> = check_arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect();
        if !check_argv.is_empty() {
            let cap = crate::config::result_inline_cap(cfg);
            let mut attempts = 0usize;
            loop {
                let chk = run_check(
                    task_id,
                    &check_argv,
                    &cur.output,
                    task_cwd,
                    results_dir,
                    cap,
                    CHECK_DEADLINE_MS,
                    cancelled.clone(),
                )
                .await;
                match chk.outcome {
                    CheckOutcome::Pass => break,
                    CheckOutcome::Reject
                        if attempts < CONTRACT_CHECK_REASKS && cur.session_id.is_some() =>
                    {
                        attempts += 1;
                        let (next, combined) = reask_leaf(
                            effective_task,
                            cur,
                            &chk.text,
                            cfg,
                            io,
                            plugin_root,
                            results_dir,
                            governance_io,
                            cancelled.clone(),
                        )
                        .await;
                        *cur = combined;
                        if next.ok {
                            cur.output = next.output;
                            revalidate_schema_if_present(cur, effective_task);
                            if !cur.ok {
                                break;
                            }
                        } else {
                            cur.raw_output = Some(cur.output.clone());
                            cur.ok = false;
                            cur.error_code = next.error_code.or_else(|| Some("check".to_string()));
                            cur.output = next.output;
                            break;
                        }
                    }
                    CheckOutcome::Reject | CheckOutcome::Broken | CheckOutcome::Cancelled => {
                        // An operator stop judged nothing, so it must not seed a correction.
                        if chk.outcome != CheckOutcome::Cancelled {
                            cur.raw_output = Some(cur.output.clone());
                        }
                        cur.ok = false;
                        cur.error_code = Some("check".to_string());
                        cur.output = chk.text;
                        break;
                    }
                }
            }
        }
    }

    // A dependency's answer is data: expose it parsed whenever it is JSON, so a `forEach`,
    // `when` or `compute` over a leaf that declared no `returns` is not handed plain text.
    // One block among several is an example the leaf quoted, not its answer.
    if cur.ok && cur.output_json.is_none() {
        let one_block = cur.output.matches("```").count() <= 2;
        cur.output_json = serde_json::from_str(cur.output.trim())
            .ok()
            .or_else(|| parse_json_detailed(&cur.output).value.filter(|_| one_block));
    }
}

/// Whether a leaf's last failure left an answer that only needs correcting: it broke a rule the
/// contract or commit gate enforces, on this same task, in the session about to resume.
pub fn needs_only_correction(prior: &Value, task: &Value, session: Option<&str>) -> bool {
    let broke_a_rule = matches!(
        prior.get("errorCode").and_then(Value::as_str),
        Some("schema" | "coverage" | "check" | crate::scheduler::commit_gate::UNCOMMITTED_WORK)
    );
    broke_a_rule
        && session.is_some()
        && prior.get("sessionId").and_then(Value::as_str) == session
        && prior.get(crate::task_key::STALE_FIELD).is_none()
        && prior.get("rawOutput").is_some_and(Value::is_string)
        && prior.get("key").and_then(Value::as_str) == Some(crate::task_key::task_key(task).as_str())
}

/// Re-enter the contract loop from a stored answer so a corrective re-run sends only the
/// correction. The caller has already decided the answer still stands and the session can
/// resume; anything else must send the whole task instead.
#[allow(clippy::too_many_arguments)]
pub async fn run_corrective(
    task: &Value,
    prior: &Value,
    task_cwd: &Path,
    cfg: &Value,
    io: &Io,
    plugin_root: &Path,
    results_dir: &Path,
    governance_io: &GovernanceIo<'_>,
    cancelled: &Option<Arc<AtomicBool>>,
) -> TaskRunResult {
    let task_id = task.get("id").and_then(Value::as_str).unwrap_or("leaf");
    let text = |key: &str| prior.get(key).and_then(Value::as_str).map(str::to_string);
    let mut cur = TaskRunResult {
        ok: true,
        exit_code: prior.get("exit").and_then(Value::as_i64).map(|c| c as i32),
        output: text("rawOutput").unwrap_or_default(),
        session_id: text("sessionId"),
        provider: text("provider"),
        runner: text("runner"),
        model: text("modelAlias").or_else(|| text("model")),
        prompt: text("prompt"),
        // The answer being corrected was paid for: the leaf's row keeps that spend.
        duration_ms: prior.get("durationMs").and_then(Value::as_u64).unwrap_or(0),
        tokens: prior.get("tokens").and_then(crate::tokens::Tokens::from_value).unwrap_or_default(),
        cost_usd: prior.get("costUsd").and_then(Value::as_f64),
        api_key_source: text("apiKeySource"),
        num_turns: prior.get("numTurns").and_then(Value::as_u64),
        ..TaskRunResult::default()
    };
    (cur.carried_tokens, cur.carried_usd) = (cur.tokens, cur.cost_usd.unwrap_or(0.0));
    let mut effective = task.clone();
    if let Some(sid) = &cur.session_id {
        effective["resume"] = json!(sid);
    }
    run_leaf_contracts(
        &mut cur,
        task_id,
        &effective,
        task_cwd,
        cfg,
        io,
        plugin_root,
        results_dir,
        governance_io,
        cancelled,
    )
    .await;
    cur
}

fn expand_result_path_str(raw: &str, results_dir: &Path) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find("{{resultPath:") {
        out.push_str(&rest[..start]);
        let after = &rest[start + "{{resultPath:".len()..];
        if let Some(end) = after.find("}}") {
            let id = after[..end].trim();
            let p = crate::results::store::result_path(results_dir, id);
            out.push_str(&p.to_string_lossy().replace('\\', "/"));
            rest = &after[end + 2..];
        } else {
            out.push_str("{{resultPath:");
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

fn expand_must_read_entry(entry: &Value, results_dir: &Path) -> Value {
    match entry {
        Value::String(s) => Value::String(expand_result_path_str(s, results_dir)),
        Value::Object(map) => {
            let mut next = map.clone();
            if let Some(Value::String(p)) = next.get("path") {
                next.insert("path".to_string(), Value::String(expand_result_path_str(p, results_dir)));
            }
            Value::Object(next)
        }
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expand_must_read_entry_resolves_result_path_placeholders() {
        let dir = Path::new("C:/tmp/run-1");
        let s = expand_must_read_entry(&json!("{{resultPath:find-a}}"), dir);
        assert_eq!(s, json!("C:/tmp/run-1/results/find-a.json"));
        let obj = expand_must_read_entry(&json!({ "path": "{{resultPath:walk-0}}", "start": 1 }), dir);
        assert_eq!(obj["path"], json!("C:/tmp/run-1/results/walk-0.json"));
    }
}
