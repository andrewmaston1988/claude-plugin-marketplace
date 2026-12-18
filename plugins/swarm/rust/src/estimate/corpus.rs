use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use crate::contracts::{identity_key, identity_of};
use crate::manifest::task_policy::is_agentless;
use crate::tokens::{Tokens, work_tokens};

#[derive(Debug, Clone, Default)]
pub struct Corpus {
    pub tokens: HashMap<String, Vec<f64>>,
    pub cost_usd: HashMap<String, Vec<f64>>,
    pub ratio: HashMap<String, Vec<f64>>,
    pub excluded: Vec<ExcludedRun>,
}

#[derive(Debug, Clone)]
pub struct ExcludedRun {
    pub project: String,
    pub run: String,
    pub roots: Vec<PathBuf>,
}

pub fn lookup_map<'a>(
    map: &'a HashMap<String, Vec<f64>>,
    key: &str,
    model: &str,
    explicit: bool,
) -> Option<&'a Vec<f64>> {
    if let Some(v) = map.get(key) {
        return Some(v);
    }
    if explicit {
        return None;
    }
    if let Some(v) = map.get(model) {
        return Some(v);
    }
    let matches: Vec<&Vec<f64>> = map
        .iter()
        .filter(|(k, _)| {
            serde_json::from_str::<Value>(k)
                .ok()
                .and_then(|v| {
                    v.as_array()
                        .and_then(|a| a.get(1)?.as_str())
                        .map(|m| m == model)
                })
                .unwrap_or(false)
        })
        .map(|(_, v)| v)
        .collect();
    if matches.len() == 1 {
        Some(matches[0])
    } else {
        None
    }
}

fn bills_in_usd(provider: Option<&str>) -> bool {
    provider == Some("claude")
}

/// Port of `loadCorpus` (`src/estimate.mjs:85-156`) over the union of `output/` and `runs/`.
pub fn load_corpus(runs_roots: &[PathBuf]) -> Corpus {
    let mut corpus = Corpus::default();
    let mut order: Vec<String> = Vec::new();
    let mut held: HashMap<String, (String, String, Vec<(PathBuf, PathBuf)>)> = HashMap::new();

    for root in runs_roots {
        let Ok(l1) = fs::read_dir(root) else {
            continue;
        };
        for a_ent in l1.flatten() {
            let Some(a) = a_ent.file_name().to_str().map(str::to_string) else {
                continue;
            };
            let Ok(l2) = fs::read_dir(a_ent.path()) else {
                continue;
            };
            for b_ent in l2.flatten() {
                let Some(b) = b_ent.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                let file = b_ent.path().join("summary.json");
                let run_key = if cfg!(windows) {
                    format!("{a}/{b}").to_ascii_lowercase()
                } else {
                    format!("{a}/{b}")
                };
                if let Some(entry) = held.get_mut(&run_key) {
                    entry.2.push((root.clone(), file));
                } else {
                    order.push(run_key.clone());
                    held.insert(run_key, (a.clone(), b, vec![(root.clone(), file)]));
                }
            }
        }
    }

    for run_key in order {
        let (project, run, paths) = held.remove(&run_key).unwrap();
        let mut text: Option<String> = None;
        let mut divergent = false;
        let mut held_roots = Vec::new();
        for (root, file) in paths {
            let Ok(current) = fs::read_to_string(&file) else {
                continue;
            };
            held_roots.push(root);
            match &text {
                None => text = Some(current),
                Some(prev) if prev != &current => {
                    divergent = true;
                    break;
                }
                _ => {}
            }
        }
        let Some(text) = text else {
            continue;
        };
        if divergent {
            corpus.excluded.push(ExcludedRun {
                project,
                run,
                roots: held_roots,
            });
            continue;
        }
        let Ok(summary) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let Some(tasks) = summary.get("tasks").and_then(Value::as_array) else {
            continue;
        };
        for row in tasks {
            if row.get("state").and_then(Value::as_str) != Some("ok")
                || row.get("model").and_then(Value::as_str).is_none()
                || is_agentless(row)
            {
                continue;
            }
            let Some(toks) = row.get("tokens").and_then(Tokens::from_value) else {
                continue;
            };
            let ident = identity_of(row);
            let key = identity_key(row);
            let work = work_tokens(Some(toks)) as f64;
            corpus.tokens.entry(key.clone()).or_default().push(work);
            if let Some(ib) = row
                .get("inputBytes")
                .and_then(Value::as_f64)
                .filter(|&b| b > 0.0)
            {
                corpus.ratio.entry(key.clone()).or_default().push(work / ib);
            }
            let billed = row.get("costClassification").and_then(Value::as_str) == Some("billed")
                || row
                    .get("costObservation")
                    .and_then(|o| o.get("classification"))
                    .and_then(Value::as_str)
                    == Some("billed");
            if let Some(usd) = row
                .get("costUsd")
                .and_then(Value::as_f64)
                .filter(|v| v.is_finite())
            {
                if bills_in_usd(ident.provider.as_deref()) || billed {
                    corpus.cost_usd.entry(key).or_default().push(usd);
                }
            }
        }
    }
    corpus
}
