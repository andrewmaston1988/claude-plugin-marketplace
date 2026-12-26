//! Usage before dispatch: stop the run on a live exhausted reading, warn otherwise, and mark a
//! provider's waiting leaves when one of its leaves has just hit the limit.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::cli::usage_cmd::read_all_provider_usage;
use crate::cli::usage_live::read_cached_or_none;
use crate::clock;
use crate::contracts::{CLAUDE_FAMILIES, identity_of};
use crate::estimate::for_each_leaf_slot;
use crate::inline_steps::{InlineKind, inline_kind};
use crate::results::log::append_run_log;
use crate::results::store::read_result;
use crate::scheduler::closing::{Seed, log_task_state};
use crate::scheduler::for_each::expand_child_plan;
use crate::task_key::{answered, dependents_closure, reusable};
use crate::task_state::TaskState;
use crate::usage::normalize::UsageSnapshot;

const DEFAULT_WARN_PCT: f64 = 80.0;
const CARRYING_ON: &str = " — carrying on";

fn enabled(cfg: &Value) -> bool {
    cfg.get("quotaPreflight").and_then(Value::as_bool) != Some(false)
}

/// Bring out-of-date usage readings up to date for the providers `plan` runs on, side by side.
/// `check` reads only the saved readings, and it refuses only on a fresh one. A failed read
/// leaves the old reading, which then only warns. Call it outside an async runtime.
pub fn refresh_usage(cfg: &Value, home: &Path, plan: &Value) {
    if !enabled(cfg) {
        return;
    }
    let tasks = plan.get("tasks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let mut providers = BTreeSet::new();
    for_each_leaf_slot(tasks, plan.get("digest"), |leaf, _| {
        providers.extend(identity_of(leaf).provider);
    });
    std::thread::scope(|s| {
        for provider in &providers {
            let saved = read_all_provider_usage(cfg, home, Some(provider), false);
            if saved.first().is_some_and(|u| !matches!(u.provenance.as_str(), "none" | "stale")) {
                continue;
            }
            s.spawn(move || read_all_provider_usage(cfg, home, Some(provider), true));
        }
    });
}

/// The leaves `task` will launch, by id. A child-plan leaf that already finished is left out.
/// The children are read as the run will make them, so the same ones count as finished. When
/// the task's stored results are being `replaced`, none do.
fn leaves_of(task: &Value, results_dir: &Path, replaced: bool) -> Vec<(String, Value)> {
    let id_of = |t: &Value| t.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let made = expand_child_plan(task).map(|(_, children)| children).unwrap_or_default();
    let tasks = if made.is_empty() { std::slice::from_ref(task) } else { made.as_slice() };
    let unfinished: HashSet<String> = tasks
        .iter()
        .filter(|t| made.is_empty() || replaced || !reusable(read_result(results_dir, &id_of(t)).as_ref(), t))
        .map(id_of)
        .collect();
    let will_run = dependents_closure(tasks, &unfinished);
    let mut leaves = Vec::new();
    for_each_leaf_slot(tasks, None, |leaf, _| {
        if will_run.contains(&id_of(leaf)) {
            leaves.push((id_of(leaf), leaf.clone()));
        }
    });
    leaves
}

fn has_fallback(task: &Value) -> bool {
    task.get("fallbackModel").and_then(Value::as_str).is_some_and(|s| !s.is_empty())
}

fn model_family(model: &str) -> Option<&'static str> {
    let lower = model.to_ascii_lowercase();
    CLAUDE_FAMILIES.iter().copied().find(|f| lower.contains(f))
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

fn warning(snap: &UsageSnapshot, detail: &str) -> Value {
    let percent = snap
        .limits
        .iter()
        .map(|l| l.percent)
        .fold(0.0f64, f64::max);
    let text = format!(
        "⚠ provider '{}' usage {} ({}){CARRYING_ON}",
        snap.provider, detail, snap.provenance
    );
    json!({
        "ts": clock::ms_to_iso(clock::now_ms()),
        "event": "quota-warn",
        "provider": snap.provider,
        "state": snap.state,
        "provenance": snap.provenance,
        "percent": percent,
        "text": text,
    })
}

/// The refusal, below any warnings already found. The run is not carrying on, so they do not say so.
fn with_warnings(warnings: &[Value], refusal: &str) -> String {
    let mut said: Vec<&str> =
        warnings.iter().filter_map(|w| w["text"].as_str()).map(|t| t.trim_end_matches(CARRYING_ON)).collect();
    said.push(refusal);
    said.join("\n")
}

/// Print and log what `check` returned, once the run is sure to start: a `run.log` left by a
/// refused run would read as an engine that died.
pub fn show_warnings(results_dir: &Path, warnings: &[Value]) {
    for row in warnings {
        crate::ui::out(row.get("text").and_then(Value::as_str).unwrap_or(""));
        let _ = append_run_log(results_dir, row);
    }
}

/// Refuse the run on a live exhausted reading that leaves a leaf without a fallback; warn on a
/// stale exhausted reading or at the configured percentage. `quotaPreflight: false` skips it all.
pub fn check(
    cfg: &Value,
    home: &Path,
    tasks: &[Value],
    seed: &Seed,
    results_dir: &Path,
) -> Result<Vec<Value>, String> {
    let mut warnings = Vec::new();
    if !enabled(cfg) {
        return Ok(warnings);
    }
    let warn_pct = cfg
        .get("quotaWarnPct")
        .and_then(Value::as_f64)
        .unwrap_or(DEFAULT_WARN_PCT);

    let mut by_provider: Vec<(String, Vec<(String, Value)>)> = Vec::new();
    for t in tasks {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if seed.states.get(id) != Some(&TaskState::Pending) {
            continue;
        }
        for leaf in leaves_of(t, results_dir, seed.replaced.contains(id)) {
            let Some(provider) = identity_of(&leaf.1).provider else {
                continue;
            };
            match by_provider.iter_mut().find(|(p, _)| *p == provider) {
                Some((_, leaves)) => leaves.push(leaf),
                None => by_provider.push((provider, vec![leaf])),
            }
        }
    }

    for (provider, leaves) in by_provider {
        let Some(mut snap) = read_all_provider_usage(cfg, home, Some(&provider), false)
            .into_iter()
            .next()
        else {
            continue;
        };
        // The shared reader reports an old Claude reading as none; here it still earns a warning.
        if provider == "claude" && snap.provenance == "none" {
            snap = read_cached_or_none("claude", cfg, home, clock::now_ms());
        }
        if snap.provenance == "none" {
            continue;
        }
        if snap.provenance == "stale" {
            warnings.push(warning(&snap, &format!("reads {} on a stale reading", snap.state)));
            continue;
        }
        if snap.state == "exhausted" {
            let undefended: Vec<&str> = leaves
                .iter()
                .filter(|(_, t)| !has_fallback(t) && blocked_by(&snap, &provider, t))
                .map(|(id, _)| id.as_str())
                .collect();
            if !undefended.is_empty() {
                let refusal = format!(
                    "provider '{provider}' usage is exhausted — {} cannot dispatch",
                    undefended.join(", ")
                );
                return Err(with_warnings(&warnings, &refusal));
            }
        }
        let over = snap.limits.iter().any(|l| l.percent >= warn_pct);
        if over {
            warnings.push(warning(&snap, &format!("is at or above {warn_pct:.0}%")));
        }
    }
    Ok(warnings)
}

/// A leaf on `source` has hit its provider's limit: every waiting leaf in the same scope without
/// a fallback is `quota` ahead of time. A finished leaf below a replaced input keeps its ok result.
pub fn mark_waiting_on_quota(
    tasks: &[Value],
    states: &mut HashMap<String, TaskState>,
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

    // A fan-out not yet expanded is held back whole, before it makes its leaves.
    for t in tasks.iter().filter(|t| matches!(inline_kind(t), None | Some(InlineKind::ForEach))) {
        let Some(id) = t.get("id").and_then(Value::as_str) else {
            continue;
        };
        if id == source || states.get(id) != Some(&TaskState::Pending) {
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
        if let Some(prior) = prior.filter(|p| answered(p, t)) {
            states.insert(id.to_string(), TaskState::Ok);
            log_task_state(results_dir, id, &TaskState::Ok, None);
            results.insert(id.to_string(), prior);
            continue;
        }
        states.insert(id.to_string(), TaskState::Quota);
        results.insert(
            id.to_string(),
            json!({ "id": id, "state": "quota", "ok": false, "provider": provider, "failureClass": "quota", "output": "provider usage exhausted" }),
        );
        log_task_state(results_dir, id, &TaskState::Quota, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_does_not_say_the_run_is_carrying_on() {
        let warned = json!({ "text": format!("⚠ codex is at or above 80%{CARRYING_ON}") });
        assert_eq!(with_warnings(&[warned], "refused"), "⚠ codex is at or above 80%\nrefused");
    }
}
