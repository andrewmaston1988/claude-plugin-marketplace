use serde_json::Value;
use std::ffi::OsString;
use std::path::Path;

use crate::clock;
use crate::contracts::display_identity;
use crate::error::Error;
use crate::flags::get_flag;
use crate::scores::aggregate::{aggregate, dedupe, overall};
use crate::scores::{read_rows, scores_path};
use crate::ui;

fn render_aspect_table(aspect_obj: &Value) {
    let name = aspect_obj.get("aspect").and_then(Value::as_str).unwrap_or("");
    let cells = aspect_obj
        .get("cells")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if cells.is_empty() {
        return;
    }
    let prior_str = aspect_obj
        .get("prior")
        .and_then(Value::as_f64)
        .map(|p| format!(" (prior {p:.2})"))
        .unwrap_or_default();
    ui::out("");
    ui::out(&format!("── {name}{prior_str}"));
    ui::out(&format!(
        "  {:<30} {:>6} {:>6} {:>4}",
        "model", "wtd", "raw", "n"
    ));
    for c in cells {
        let model = display_identity(c);
        let wtd = c
            .get("weighted")
            .and_then(Value::as_f64)
            .map(|v| format!("{v:.2}"))
            .unwrap_or_else(|| "—".to_string());
        let raw = c
            .get("raw")
            .and_then(Value::as_f64)
            .map(|v| format!("{v:.2}"))
            .unwrap_or_else(|| "—".to_string());
        let n = c.get("n").and_then(Value::as_u64).unwrap_or(0);
        ui::out(&format!("  {:<30} {:>6} {:>6} {:>4}", model, wtd, raw, n));
    }
}

fn render_infra_footer(infra: &[Value]) {
    if infra.is_empty() {
        return;
    }
    ui::out("");
    ui::out("── infra / harness outcomes (excluded from quality scores)");
    for row in infra {
        let model = display_identity(row);
        let n = row.get("n").and_then(Value::as_u64).unwrap_or(0);
        ui::out(&format!("  {model}: {n}"));
    }
}

/// Native `swarm perf [--overall | --aspect <a> | --aspects] [--model <m>] [--domain <d>] [--task <t>] [--all]`
/// (`scripts/cmd-perf.mjs`), backed directly by `crate::scores::aggregate`.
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
    let show_all = rest.iter().any(|a| a == "--all");

    let path = scores_path(state_dir);
    let raw_rows = read_rows(&path);
    let deduped = dedupe(&raw_rows, state_dir);
    let filtered: Vec<Value> = deduped
        .iter()
        .filter(|r| {
            model_filter.is_none_or(|m| r.get("model").and_then(Value::as_str) == Some(m))
                && domain_filter.is_none_or(|d| r.get("domain").and_then(Value::as_str) == Some(d))
                && task_filter.is_none_or(|t| r.get("task").and_then(Value::as_str) == Some(t))
        })
        .cloned()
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
    ui::out(&format!("model scores: {counted} · {}", path.display()));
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
        ui::out(&format!("filter: {}", filters.join(" · ")));
    }
    if filtered.is_empty() {
        ui::out("no matching score rows yet — grade a run with `swarm grade --init <resultsDir>`.");
        return Ok(0);
    }

    let now = clock::now_ms();
    if aspect_view {
        let report = aggregate(&filtered, aspect_filter, false, now, state_dir);
        for a in report["aspects"].as_array().map(Vec::as_slice).unwrap_or(&[]) {
            render_aspect_table(a);
        }
        render_infra_footer(report["infra"].as_array().map(Vec::as_slice).unwrap_or(&[]));
        return Ok(0);
    }

    let report = overall(&filtered, false, now, state_dir);
    let cells = report["cells"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    ui::out("");
    ui::out(&format!(
        "  {:<30} {:>7} {:>6} {:>6} {:>6} {:>6} {:>4}",
        "model", "overall", "adher", "hando", "truth", "depth", "n"
    ));
    let mut hidden = 0usize;
    for c in cells {
        if !show_all && c.get("supersededBy").is_some_and(|v| !v.is_null()) {
            hidden += 1;
            continue;
        }
        let model = display_identity(c);
        let fmt = |v: Option<f64>| {
            v.map(|x| format!("{x:.2}"))
                .unwrap_or_else(|| "—".to_string())
        };
        let comb = fmt(c.get("combined").and_then(Value::as_f64));
        let wtds = c.get("wtds");
        let a = |k: &str| fmt(wtds.and_then(|m| m.get(k)).and_then(Value::as_f64));
        let n = c.get("n").and_then(Value::as_u64).unwrap_or(0);
        ui::out(&format!(
            "  {:<30} {:>7} {:>6} {:>6} {:>6} {:>6} {:>4}",
            model,
            comb,
            a("adherence"),
            a("handoff"),
            a("truthfulness"),
            a("depth"),
            n
        ));
    }
    if hidden > 0 {
        ui::out(&format!("  ({hidden} superseded hidden — pass --all to show)"));
    }
    render_infra_footer(report["infra"].as_array().map(Vec::as_slice).unwrap_or(&[]));
    ui::out("");
    ui::out("overall = mean of the four universal weighted scores · `--aspects` for per-aspect tables.");
    Ok(0)
}
