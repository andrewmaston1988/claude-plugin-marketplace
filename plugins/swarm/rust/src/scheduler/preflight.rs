//! Usage before dispatch: stop the run on a live exhausted reading, warn otherwise, and mark a
//! provider's waiting leaves when one of its leaves has just hit the limit.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::cli::usage_cmd::read_all_provider_usage;
use crate::clock;
use crate::contracts::identity_of;
use crate::inline_steps::is_agentless;
use crate::results::log::append_run_log;
use crate::results::store::read_result;
use crate::scheduler::closing::log_task_state;
use crate::usage::normalize::UsageSnapshot;

const DEFAULT_WARN_PCT: f64 = 80.0;
const FAMILIES: [&str; 4] = ["fable", "opus", "sonnet", "haiku"];

fn has_fallback(task: &Value) -> bool {
    task.get("fallbackModel").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
}

fn model_family(model: &str) -> Option<&'static str> {
    let lower = model.to_ascii_lowercase();
    FAMILIES.into_iter().find(|f| lower.contains(f))
}

/// Families whose own Claude limit is used up; empty means the whole provider is out.
fn exhausted_families(snap: &UsageSnapshot) -> Vec<&'static str> {
    let mut families: Vec<&'static str> = snap
        .limits
        .iter()
        .filter(|l| l.percent >= 100.0)
        .filter_map(|l| {
            let scope = l.scope.as_deref()?;
            model_family(scope)
        })
        .collect();
    families.sort_unstable();
    families.dedup();
    families
}

fn blocked_by(snap: &UsageSnapshot, provider: &str, task: &Value) -> bool {
    if provider != "claude" {
        return true;
    }
    let families = exhausted_families(snap);
    if families.is_empty() {
        return true;
    }
    let model = task.get("model").and_then(Value::as_str).unwrap_or("");
    model_family(model).is_some_and(|f| families.contains(&f))
}

fn warn(results_dir: &Path, snap: &UsageSnapshot, detail: &str) {
    let percent = snap
        .limits
        .iter()
        .map(|l| l.percent)
        .fold(0.0f64, f64::max);
    let text = format!(
        "⚠ provider '{}' usage {} ({}) — carrying on",
        snap.provider, detail, snap.provenance
    );
    crate::ui::out(&text);
    let _ = append_run_log(
        results_dir,
        &json!({
            "ts": clock::ms_to_iso(clock::now_ms()),
            "event": "quota-warn",
            "provider": snap.provider,
            "state": snap.state,
            "provenance": snap.provenance,
            "percent": percent,
            "text": text,
        }),
    );
}

/// Refuse the run on a live exhausted reading that leaves a leaf without a fallback; warn on a
/// stale exhausted reading or at the configured percentage. `quotaPreflight: false` skips it all.
pub fn check(
    cfg: &Value,
    home: &Path,
    tasks: &[Value],
    states: &HashMap<String, String>,
    results_dir: &Path,
) -> Result<(), String> {
    if cfg.get("quotaPreflight").and_then(Value::as_bool) == Some(false) {
        return Ok(());
    }
    let warn_pct = cfg
        .get("quotaWarnPct")
        .and_then(Value::as_f64)
        .unwrap_or(DEFAULT_WARN_PCT);

    let mut by_provider: Vec<(String, Vec<&Value>)> = Vec::new();
    for t in tasks.iter().filter(|t| !is_agentless(t)) {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if states.get(id).map(String::as_str) != Some("pending") {
            continue;
        }
        let Some(provider) = identity_of(t).provider else {
            continue;
        };
        match by_provider.iter_mut().find(|(p, _)| *p == provider) {
            Some((_, leaves)) => leaves.push(t),
            None => by_provider.push((provider, vec![t])),
        }
    }

    for (provider, leaves) in by_provider {
        let Some(snap) = read_all_provider_usage(cfg, home, Some(&provider), false)
            .into_iter()
            .next()
        else {
            continue;
        };
        if snap.provenance == "none" {
            continue;
        }
        if snap.provenance == "stale" {
            warn(
                results_dir,
                &snap,
                &format!("reads {} on a stale reading", snap.state),
            );
            continue;
        }
        if snap.state == "exhausted" {
            let undefended: Vec<&str> = leaves
                .iter()
                .filter(|t| !has_fallback(t))
                .filter(|t| blocked_by(&snap, &provider, t))
                .filter_map(|t| t.get("id").and_then(Value::as_str))
                .collect();
            if !undefended.is_empty() {
                return Err(format!(
                    "provider '{provider}' usage is exhausted — {} cannot dispatch",
                    undefended.join(", ")
                ));
            }
        }
        let over = snap.limits.iter().any(|l| l.percent >= warn_pct);
        if over {
            warn(
                results_dir,
                &snap,
                &format!("is at or above {warn_pct:.0}%"),
            );
        }
    }
    Ok(())
}

/// A leaf on `source` has hit its provider's limit: every waiting leaf in the same scope without
/// a fallback is `quota` ahead of time. A finished leaf below a replaced input keeps its ok result.
pub fn mark_waiting_on_quota(
    tasks: &[Value],
    states: &mut HashMap<String, String>,
    results: &mut HashMap<String, Value>,
    results_dir: &Path,
    source: &str,
    message: &str,
    cold: &HashSet<String>,
) {
    let Some(source_task) = tasks
        .iter()
        .find(|t| t.get("id").and_then(Value::as_str) == Some(source))
    else {
        return;
    };
    let Some(provider) = identity_of(source_task).provider else {
        return;
    };
    // Claude limits are per model family when the transcript names one.
    let family = (provider == "claude").then(|| model_family(message)).flatten();

    for t in tasks.iter().filter(|t| !is_agentless(t)) {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if id == source || states.get(id).map(String::as_str) != Some("pending") {
            continue;
        }
        if has_fallback(t) || identity_of(t).provider.as_deref() != Some(provider.as_str()) {
            continue;
        }
        if let Some(family) = family {
            let model = t.get("model").and_then(Value::as_str).unwrap_or("");
            if model_family(model) != Some(family) {
                continue;
            }
        }
        let prior = (!cold.contains(id)).then(|| read_result(results_dir, id)).flatten();
        if let Some(prior) = prior.filter(|p| p.get("ok").and_then(Value::as_bool) == Some(true)) {
            states.insert(id.to_string(), "ok".to_string());
            results.insert(id.to_string(), prior);
            continue;
        }
        states.insert(id.to_string(), "quota".to_string());
        results.insert(
            id.to_string(),
            json!({ "id": id, "state": "quota", "ok": false, "provider": provider, "failureClass": "quota", "output": "provider usage exhausted" }),
        );
        log_task_state(results_dir, id, "quota", None);
    }
}
