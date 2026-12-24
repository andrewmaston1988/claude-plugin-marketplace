//! The run's projected-spend warning: once, from the second finished leaf on, in dollars
//! only when every finished leaf was billed on a real key.

use std::collections::HashMap;
use std::path::Path;

use serde_json::{Value, json};

use crate::clock;
use crate::estimate::{for_each_leaf_slot, project_run};
use crate::results::log::append_run_log;
use crate::scheduler::run_task::TaskRunResult;
use crate::text::format_tokens;

const DEFAULT_COST_WARN_USD: f64 = 10.0;
const DEFAULT_COST_WARN_TOKENS: u64 = 5_000_000;

#[derive(Default)]
pub struct Spend {
    completed: usize,
    /// Settled leaves that used nothing: done, but no guide to what the rest will cost.
    idle: usize,
    tokens: u64,
    usd: f64,
    every_leaf_billed: bool,
    fired: bool,
}

impl Spend {
    pub fn new() -> Self {
        Self {
            every_leaf_billed: true,
            ..Self::default()
        }
    }

    /// Whether the saved result was billed on a real API key, not a subscription or estimate.
    fn real_key(res: &TaskRunResult) -> bool {
        res.api_key_source
            .as_deref()
            .is_some_and(|s| !s.is_empty() && s != "none")
    }

    /// Leaves not yet settled, an unexpanded fan-out counted at its cap: the worst case.
    fn remaining(tasks: &[Value], states: &HashMap<String, String>) -> usize {
        let mut left = 0;
        for t in tasks.iter().filter(|t| t.get("aggregate").is_none()) {
            let alive = t.get("id").and_then(Value::as_str).is_some_and(|id| {
                matches!(
                    states.get(id).map(String::as_str),
                    Some("pending" | "running" | "retrying")
                )
            });
            if alive {
                for_each_leaf_slot(std::slice::from_ref(t), None, |_, copies| left += copies);
            }
        }
        left
    }

    /// Account for one settled leaf; warn once when the projection passes the limit.
    pub fn observe(
        &mut self,
        res: &TaskRunResult,
        cfg: &Value,
        tasks: &[Value],
        states: &HashMap<String, String>,
        results_dir: &Path,
    ) -> Option<Value> {
        // A leaf that never got to work says nothing about the rate.
        let tokens = res.tokens.work().saturating_sub(res.carried_tokens.work());
        let usd = res.cost_usd.unwrap_or(0.0) - res.carried_usd;
        if tokens == 0 && usd <= 0.0 {
            self.idle += 1;
            return None;
        }
        self.completed += 1;
        self.tokens = self.tokens.saturating_add(tokens);
        self.usd += usd;
        self.every_leaf_billed &= res.cost_usd.is_some() && Self::real_key(res);

        if cfg.get("costWarn").and_then(Value::as_bool) == Some(false) || self.fired {
            return None;
        }
        let money_on = cfg
            .pointer("/display/money")
            .and_then(Value::as_bool)
            == Some(true);
        let use_usd = money_on && self.every_leaf_billed && self.usd > 0.0;
        let (spent, threshold) = if use_usd {
            (
                self.usd,
                cfg.get("costWarnUsd")
                    .and_then(Value::as_f64)
                    .unwrap_or(DEFAULT_COST_WARN_USD),
            )
        } else {
            (
                self.tokens as f64,
                cfg.get("costWarnTokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(DEFAULT_COST_WARN_TOKENS) as f64,
            )
        };
        let remaining = Self::remaining(tasks, states);
        let projected = project_run(spent, self.completed, remaining)?;
        if projected < threshold {
            return None;
        }
        self.fired = true;
        let done = self.completed + self.idle;
        let total = done + remaining;
        let text = if use_usd {
            format!(
                "⚠ projected ~${projected:.2} for this run (threshold ${threshold:.2}) — {done}/{total} leaves done"
            )
        } else {
            format!(
                "⚠ projected ~{} tokens for this run (threshold {}) — {done}/{total} leaves done",
                format_tokens(projected.round() as u64),
                format_tokens(threshold.round() as u64),
            )
        };
        crate::ui::out(&text);
        let row = json!({
            "ts": clock::ms_to_iso(clock::now_ms()),
            "event": "cost-warn",
            "unit": if use_usd { "usd" } else { "tokens" },
            "projected": projected,
            "threshold": threshold,
            "text": text,
        });
        let _ = append_run_log(results_dir, &row);
        Some(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spend_carried_from_an_earlier_run_is_not_projected() {
        let dir = crate::temp_dir::swarm_temp_dir("spend-carried").unwrap();
        let tokens = |n: u64| crate::tokens::Tokens { input: n, ..Default::default() };
        let res = TaskRunResult { ok: true, tokens: tokens(1_010), carried_tokens: tokens(1_000), ..Default::default() };
        let cfg = json!({ "costWarnTokens": 500 });
        let tasks = [json!({ "id": "a" }), json!({ "id": "b" }), json!({ "id": "c", "model": "m" })];
        let states = HashMap::from([("c".to_string(), "pending".to_string())]);
        let mut spend = Spend::new();
        for _ in 0..2 {
            assert!(spend.observe(&res, &cfg, &tasks, &states, &dir).is_none(), "10 tokens each, not 1,010");
        }
        let fresh = TaskRunResult { ok: true, tokens: tokens(1_010), ..Default::default() };
        assert!(spend.observe(&fresh, &cfg, &tasks, &states, &dir).is_some(), "this run's own spend still counts");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_leaf_that_used_nothing_still_counts_as_done() {
        let dir = crate::temp_dir::swarm_temp_dir("spend-idle").unwrap();
        let tasks = [json!({ "id": "d", "model": "m" })];
        let states = HashMap::from([("d".to_string(), "pending".to_string())]);
        let cfg = json!({ "costWarnTokens": 500 });
        let used = crate::tokens::Tokens { input: 400, ..Default::default() };
        let worked = TaskRunResult { ok: true, tokens: used, ..Default::default() };
        let mut spend = Spend::new();
        spend.observe(&TaskRunResult { cost_usd: Some(0.0), ..Default::default() }, &cfg, &tasks, &states, &dir);
        spend.observe(&worked, &cfg, &tasks, &states, &dir);
        let row = spend.observe(&worked, &cfg, &tasks, &states, &dir).unwrap();
        assert!(row["text"].as_str().unwrap().contains("3/4 leaves done"), "{row}");
        assert_eq!(row["projected"], 1200.0, "the idle leaf does not lower the rate");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
