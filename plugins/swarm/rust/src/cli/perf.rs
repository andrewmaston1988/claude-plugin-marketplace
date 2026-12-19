use serde_json::Value;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::Path;

use crate::aspects::UNIVERSAL as UNIVERSAL_ASPECTS;
use crate::clock;
use crate::error::Error;
use crate::flags::get_flag;
use crate::scores::{canonical_run_key, read_rows};
use crate::ui;

fn dedupe_rows(rows: &[Value], home: &Path) -> Vec<Value> {
    let mut by_key: BTreeMap<(String, String), Value> = BTreeMap::new();
    let mut unkeyed = Vec::new();
    for r in rows {
        let run = r
            .get("run")
            .and_then(Value::as_str)
            .and_then(|p| canonical_run_key(p, home));
        let leaf = r.get("leaf").and_then(Value::as_str).map(str::to_string);
        if let (Some(rk), Some(lk)) = (run, leaf) {
            by_key.insert((rk, lk), r.clone());
        } else {
            unkeyed.push(r.clone());
        }
    }
    let mut out: Vec<Value> = by_key.into_values().collect();
    out.extend(unkeyed);
    out
}

/// Native `swarm perf [--overall | --aspect <a> | --aspects] [--model <m>] [--domain <d>] [--task <t>] [--all]`
/// (`scripts/cmd-perf.mjs`).
pub fn run(argv: &[OsString], _plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let aspect_filter = get_flag("aspect", &rest);
    let model_filter = get_flag("model", &rest);
    let domain_filter = get_flag("domain", &rest);
    let task_filter = get_flag("task", &rest);
    let aspect_view = rest.iter().any(|a| a == "--aspects") || aspect_filter.is_some();

    let scores_path = state_dir.join("model-scores.jsonl");
    let raw_rows = read_rows(&scores_path);
    let deduped = dedupe_rows(&raw_rows, state_dir);
    let filtered: Vec<&Value> = deduped
        .iter()
        .filter(|r| {
            model_filter.is_none_or(|m| r.get("model").and_then(Value::as_str) == Some(m))
                && domain_filter.is_none_or(|d| r.get("domain").and_then(Value::as_str) == Some(d))
                && task_filter.is_none_or(|t| r.get("task").and_then(Value::as_str) == Some(t))
        })
        .collect();

    let counted = if deduped.len() == raw_rows.len() {
        format!("{} row(s)", deduped.len())
    } else {
        format!(
            "{} row(s) ({} lines, re-grades superseded)",
            deduped.len(),
            raw_rows.len()
        )
    };
    ui::out(&format!("model scores: {counted} · {}", scores_path.display()));
    let mut filters = Vec::new();
    if let Some(a) = aspect_filter {
        filters.push(format!("aspect={a}"));
    }
    if let Some(m) = model_filter {
        filters.push(format!("model={m}"));
    }
    if let Some(d) = domain_filter {
        filters.push(format!("domain={d}"));
    }
    if let Some(t) = task_filter {
        filters.push(format!("task={t}"));
    }
    if !filters.is_empty() {
        ui::out(&format!("filters: {}", filters.join(" · ")));
    }
    ui::out("");

    let _now = clock::now_ms();
    if !aspect_view {
        let mut by_model: BTreeMap<String, (usize, String, BTreeMap<String, Vec<f64>>)> =
            BTreeMap::new();
        for r in &filtered {
            let model = r
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_string();
            let ts = r
                .get("ts")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(10)
                .collect::<String>();
            let entry = by_model
                .entry(model)
                .or_insert_with(|| (0, String::new(), BTreeMap::new()));
            entry.0 += 1;
            if ts > entry.1 {
                entry.1 = ts;
            }
            if let Some(grades) = r.get("grades").and_then(Value::as_object) {
                for (k, v) in grades {
                    if let Some(n) = v.as_f64() {
                        entry.2.entry(k.clone()).or_default().push(n);
                    }
                }
            }
        }
        let w = by_model.keys().map(String::len).max().unwrap_or(5).max(5);
        let univ_hdr: String = UNIVERSAL_ASPECTS
            .iter()
            .map(|a| format!("{:>5}", &a[..a.len().min(5)]))
            .collect::<Vec<_>>()
            .join("  ");
        ui::out(&format!(
            "    {:<w$}    n  last graded  overall  {univ_hdr}",
            "model"
        ));
        let mut ranked: Vec<(String, usize, String, Option<f64>, Vec<Option<f64>>)> = by_model
            .into_iter()
            .map(|(m, (n, last, map))| {
                let means: Vec<Option<f64>> = UNIVERSAL_ASPECTS
                    .iter()
                    .map(|a| {
                        map.get(*a)
                            .filter(|v| !v.is_empty())
                            .map(|v| v.iter().sum::<f64>() / v.len() as f64)
                    })
                    .collect();
                let present: Vec<f64> = means.iter().flatten().copied().collect();
                let overall = (!present.is_empty())
                    .then(|| present.iter().sum::<f64>() / present.len() as f64);
                (m, n, last, overall, means)
            })
            .collect();
        ranked.sort_by(|a, b| {
            b.3.unwrap_or(-1.0)
                .partial_cmp(&a.3.unwrap_or(-1.0))
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        for (m, n, last, ov, means) in ranked {
            let last_s = if last.is_empty() { "—" } else { last.as_str() };
            let ov_s = ov
                .map(|v| format!("{v:.2}"))
                .unwrap_or_else(|| "—".to_string());
            let cols: String = means
                .iter()
                .map(|o| {
                    format!(
                        "{:>5}",
                        o.map(|v| format!("{v:.2}"))
                            .unwrap_or_else(|| "—".to_string())
                    )
                })
                .collect::<Vec<_>>()
                .join("  ");
            ui::out(&format!("    {m:<w$}  {n:>3}  {last_s:<11}  {ov_s:>7}  {cols}"));
        }
        ui::out("    overall = mean of the four universal weighted scores; capability aspects excluded");
        return Ok(0);
    }

    let mut aspects: Vec<String> = if let Some(a) = aspect_filter {
        vec![a.to_string()]
    } else {
        UNIVERSAL_ASPECTS.iter().map(|s| (*s).to_string()).collect()
    };
    if aspect_filter.is_none() {
        for r in &filtered {
            if let Some(grades) = r.get("grades").and_then(Value::as_object) {
                for k in grades.keys() {
                    if !aspects.contains(k) {
                        aspects.push(k.clone());
                    }
                }
            }
        }
    }
    for asp in aspects {
        let is_univ = UNIVERSAL_ASPECTS.contains(&asp.as_str());
        ui::out(&format!(
            "{asp}{}",
            if is_univ { "  (universal)" } else { "" }
        ));
        let mut by_m: BTreeMap<String, Vec<f64>> = BTreeMap::new();
        for r in &filtered {
            if let Some(v) = r
                .get("grades")
                .and_then(|g| g.get(&asp))
                .and_then(Value::as_f64)
            {
                let m = r
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                by_m.entry(m).or_default().push(v);
            }
        }
        if by_m.is_empty() {
            ui::out("    n=0 — no rows");
            continue;
        }
        let w = by_m.keys().map(String::len).max().unwrap_or(5);
        for (m, vals) in by_m {
            let mean = vals.iter().sum::<f64>() / vals.len() as f64;
            ui::out(&format!("    {m:<w$}  n={:<3}  mean={mean:.2}", vals.len()));
        }
    }
    Ok(0)
}
