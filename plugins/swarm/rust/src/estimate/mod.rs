pub mod corpus;
pub use corpus::{Corpus, ExcludedRun, load_corpus};

use serde_json::Value;
use std::collections::{BTreeMap, HashMap};

use corpus::lookup_map;
use crate::contracts::{identity_key, identity_of};
use crate::manifest::context_fit::size_reads;
use crate::manifest::task_policy::is_agentless;
use crate::text::format_tokens;

pub const MIN_RATIO_SAMPLES: usize = 3;

pub fn median(nums: &[f64]) -> f64 {
    let mut s = nums.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    let mid = s.len() / 2;
    if s.len() % 2 == 1 {
        s[mid]
    } else {
        (s[mid - 1] + s[mid]) / 2.0
    }
}

/// Port of `inputBytesOf` (`src/estimate.mjs:58-63`).
pub fn input_bytes_of(t: &Value) -> Option<usize> {
    if is_agentless(t) {
        return None;
    }
    let sized = size_reads(t);
    if sized.partial {
        return None;
    }
    let prompt_bytes = t.get("prompt").and_then(Value::as_str).unwrap_or("").len();
    Some(prompt_bytes + sized.bytes)
}

/// Port of `leafCounts` (`src/estimate.mjs:163-180`).
pub fn leaf_counts(tasks: &[Value], digest: Option<&Value>) -> BTreeMap<String, usize> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for t in tasks {
        if is_agentless(t) {
            continue;
        }
        let mult = t
            .get("forEach")
            .and_then(|f| f.get("maxItems"))
            .and_then(Value::as_u64)
            .unwrap_or(1) as usize;
        if let Some(children) = t
            .get("childPlan")
            .and_then(|c| c.get("tasks"))
            .and_then(Value::as_array)
        {
            for c in children {
                if is_agentless(c) {
                    continue;
                }
                let cmult = c
                    .get("forEach")
                    .and_then(|f| f.get("maxItems"))
                    .and_then(Value::as_u64)
                    .unwrap_or(1) as usize;
                if let Some(m) = c.get("model").and_then(Value::as_str) {
                    *counts.entry(m.to_string()).or_insert(0) += mult * cmult;
                }
            }
            continue;
        }
        if let Some(m) = t.get("model").and_then(Value::as_str) {
            *counts.entry(m.to_string()).or_insert(0) += mult;
        }
    }
    if let Some(m) = digest
        .and_then(|d| d.get("model"))
        .and_then(Value::as_str)
    {
        *counts.entry(m.to_string()).or_insert(0) += 1;
    }
    counts
}

/// Port of `integrateCaps` (`src/estimate.mjs:186-197`).
pub fn integrate_caps(tasks: &[Value]) -> Vec<String> {
    let by_id: HashMap<&str, &Value> = tasks
        .iter()
        .filter_map(|t| t.get("id").and_then(Value::as_str).map(|id| (id, t)))
        .collect();
    let mut lines = Vec::new();
    for t in tasks {
        let Some(from) = t
            .get("integrate")
            .and_then(|i| i.get("from"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        let tid = t.get("id").and_then(Value::as_str).unwrap_or("");
        for src_id in from.iter().filter_map(Value::as_str) {
            if let Some(max) = by_id
                .get(src_id)
                .and_then(|s| s.get("forEach"))
                .and_then(|f| f.get("maxItems"))
                .and_then(Value::as_u64)
            {
                lines.push(format!("{tid} ≤ {max} branches ({src_id} forEach)"));
            }
        }
    }
    lines
}

#[derive(Debug, Clone)]
pub struct EstimateModelRow {
    pub provider: Option<String>,
    pub model: String,
    pub leaves: usize,
    pub per_leaf: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct RunEstimate {
    pub tokens: f64,
    pub usd: Option<f64>,
    pub counted: Vec<EstimateModelRow>,
    pub unknown: Vec<EstimateModelRow>,
    pub flat_leaves: usize,
    pub excluded_count: usize,
}

/// Port of `estimateRun` (`src/estimate.mjs:202-267`).
pub fn estimate_run(tasks: &[Value], digest: Option<&Value>, corpus: &Corpus) -> Option<RunEstimate> {
    struct Acc {
        provider: Option<String>,
        model: String,
        explicit: bool,
        key: String,
        leaves: usize,
        sized_leaves: usize,
        input_bytes: usize,
    }
    let mut order: Vec<String> = Vec::new();
    let mut counts: HashMap<String, Acc> = HashMap::new();

    let mut add = |task: &Value, leaves: usize| {
        if is_agentless(task) {
            return;
        }
        let ident = identity_of(task);
        let Some(model) = ident.model else {
            return;
        };
        let key = identity_key(task);
        let bytes = task
            .get("inputBytes")
            .and_then(Value::as_u64)
            .filter(|&b| b > 0)
            .map(|b| b as usize)
            .or_else(|| input_bytes_of(task));
        let sized = if bytes.is_some_and(|b| b > 0) { leaves } else { 0 };
        let add_bytes = bytes.map_or(0, |b| b * sized);
        if let Some(cur) = counts.get_mut(&key) {
            cur.leaves += leaves;
            cur.sized_leaves += sized;
            cur.input_bytes += add_bytes;
        } else {
            order.push(key.clone());
            counts.insert(
                key.clone(),
                Acc {
                    provider: ident.provider,
                    model,
                    explicit: ident.explicit,
                    key,
                    leaves,
                    sized_leaves: sized,
                    input_bytes: add_bytes,
                },
            );
        }
    };

    for t in tasks {
        if is_agentless(t) {
            continue;
        }
        let mult = t
            .get("forEach")
            .and_then(|f| f.get("maxItems"))
            .and_then(Value::as_u64)
            .unwrap_or(1) as usize;
        if let Some(children) = t
            .get("childPlan")
            .and_then(|c| c.get("tasks"))
            .and_then(Value::as_array)
        {
            for c in children {
                let cmult = c
                    .get("forEach")
                    .and_then(|f| f.get("maxItems"))
                    .and_then(Value::as_u64)
                    .unwrap_or(1) as usize;
                add(c, mult * cmult);
            }
        } else {
            add(t, mult);
        }
    }
    if let Some(d) = digest.filter(|d| d.get("model").is_some()) {
        add(d, 1);
    }

    let mut counted = Vec::new();
    let mut unknown = Vec::new();
    let mut flat_leaves = 0usize;
    let mut tokens = 0.0f64;

    for key in order {
        let acc = &counts[&key];
        let out_provider = if acc.explicit {
            acc.provider.clone()
        } else {
            None
        };
        let Some(samples) = lookup_map(&corpus.tokens, &acc.key, &acc.model, acc.explicit)
            .filter(|s| !s.is_empty())
        else {
            unknown.push(EstimateModelRow {
                provider: out_provider,
                model: acc.model.clone(),
                leaves: acc.leaves,
                per_leaf: None,
            });
            continue;
        };
        let ratios = lookup_map(&corpus.ratio, &acc.key, &acc.model, acc.explicit);
        let ratio_priced =
            acc.sized_leaves > 0 && ratios.is_some_and(|r| r.len() >= MIN_RATIO_SAMPLES);
        let flat = if ratio_priced {
            acc.leaves - acc.sized_leaves
        } else {
            acc.leaves
        };
        flat_leaves += flat;
        let med_tok = median(samples);
        tokens += flat as f64 * med_tok
            + if ratio_priced {
                median(ratios.unwrap()) * acc.input_bytes as f64
            } else {
                0.0
            };
        counted.push(EstimateModelRow {
            provider: out_provider,
            model: acc.model.clone(),
            leaves: acc.leaves,
            per_leaf: Some(med_tok),
        });
    }

    let excluded_count = corpus.excluded.len();
    if counted.is_empty() {
        return (excluded_count > 0).then_some(RunEstimate {
            tokens: 0.0,
            usd: None,
            counted,
            unknown,
            flat_leaves: 0,
            excluded_count,
        });
    }
    let usd = if unknown.is_empty() {
        let mut total = 0.0;
        let mut all_priced = true;
        for c in &counted {
            let val = serde_json::json!({ "provider": c.provider, "model": c.model });
            let k = identity_key(&val);
            if let Some(samples) = lookup_map(&corpus.cost_usd, &k, &c.model, c.provider.is_some())
                .filter(|s| !s.is_empty())
            {
                total += c.leaves as f64 * median(samples);
            } else {
                all_priced = false;
                break;
            }
        }
        all_priced.then_some(total)
    } else {
        None
    };

    Some(RunEstimate {
        tokens,
        usd,
        counted,
        unknown,
        flat_leaves,
        excluded_count,
    })
}

pub fn project_run(spent: f64, completed: usize, remaining: usize) -> Option<f64> {
    if completed < 2 {
        return None;
    }
    Some(spent + (spent / completed as f64) * remaining as f64)
}

fn unknown_reason(unknown: &[EstimateModelRow]) -> String {
    let leaves: usize = unknown.iter().map(|u| u.leaves).sum();
    let names: Vec<String> = unknown
        .iter()
        .map(|u| match &u.provider {
            Some(p) => format!("{p}/{}", u.model),
            None => u.model.clone(),
        })
        .collect();
    format!(
        "no history for: {} — {leaves} leaves uncounted",
        names.join(", ")
    )
}

/// Port of `formatEstimate` (`src/estimate.mjs:283-298`).
pub fn format_estimate(est: Option<&RunEstimate>) -> String {
    let Some(est) = est else {
        return "estimate: none (no run history yet)".to_string();
    };
    let excluded = if est.excluded_count > 0 {
        let s = if est.excluded_count == 1 { "" } else { "s" };
        format!("{} ambiguous two-root sample{s} excluded", est.excluded_count)
    } else {
        String::new()
    };
    if est.counted.is_empty() {
        let mut parts = Vec::new();
        if !excluded.is_empty() {
            parts.push(excluded);
        }
        if !est.unknown.is_empty() {
            parts.push(unknown_reason(&est.unknown));
        }
        let why = parts.join("; ");
        return if why.is_empty() {
            "estimate: none (no usable run history)".to_string()
        } else {
            format!("estimate: none (no usable run history — {why})")
        };
    }
    let mut line = format!("estimated ~{} tokens", format_tokens(est.tokens.round() as u64));
    if let Some(usd) = est.usd {
        line.push_str(&format!(" · ~${usd:.2}"));
    }
    if est.flat_leaves > 0 {
        line.push_str(&format!(
            " · {} leaves at flat per-leaf median — input size not reflected",
            est.flat_leaves
        ));
    }
    if !est.unknown.is_empty() {
        line.push_str(&format!(" ({})", unknown_reason(&est.unknown)));
    }
    if !excluded.is_empty() {
        line.push_str(&format!(" · {excluded}"));
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runlog::read_roots;
    use serde_json::json;
    use std::fs;

    #[test]
    fn loads_output_only_history_corpus_and_formats_estimate() {
        let home = std::env::temp_dir().join(format!("swarm-est-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        let run = home.join("output").join("proj").join("audit-1");
        fs::create_dir_all(&run).unwrap();
        fs::write(
            run.join("summary.json"),
            json!({
                "tasks": [{
                    "id": "a",
                    "state": "ok",
                    "provider": "claude",
                    "model": "claude-sonnet-4-6",
                    "tokens": { "input": 1000, "output": 500, "cacheCreation": 0, "cacheRead": 2000 },
                    "costUsd": 0.15
                }]
            })
            .to_string(),
        )
        .unwrap();
        let corpus = load_corpus(&read_roots(&home));
        let tasks = vec![json!({
            "id": "a",
            "provider": "claude",
            "model": "claude-sonnet-4-6",
            "prompt": "hello"
        })];
        let est = estimate_run(&tasks, None, &corpus).unwrap();
        assert_eq!(est.tokens, 1500.0);
        assert_eq!(est.usd, Some(0.15));
        let line = format_estimate(Some(&est));
        assert!(line.contains("estimated ~1.5k tokens · ~$0.15"));
        let _ = fs::remove_dir_all(&home);
    }
}
