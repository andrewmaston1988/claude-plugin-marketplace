use std::collections::BTreeSet;

use serde_json::{Map, Value, json};

use crate::aspects::{ASPECTS, UNIVERSAL};
use crate::http::{Request, Response};
use crate::serve::model::ModelHost;
use crate::serve::perf_views;
use crate::serve::routes::RouteConfig;
use crate::serve::serve_now_ms;

pub(crate) fn handle_api_cost(cfg: &RouteConfig, model: &ModelHost) -> Response {
    match model.call("cost_view", json!({ "grading": cfg.grading })) {
        Ok(mut v) => {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("grading".into(), Value::Bool(cfg.grading));
            }
            Response::json(200, &v)
        }
        Err(_) => Response::json(500, &json!({ "error": "internal" })),
    }
}

fn rank_of(cells: &[Value], model: &str, cloud_suffix: &str) -> Value {
    let ranked: Vec<Value> = perf_views::rank_cells(cells, cloud_suffix, None)
        .into_iter()
        .filter(|c| {
            c.get("combined").is_some_and(|v| !v.is_null())
                && c.get("supersededBy").is_none()
        })
        .collect();
    match ranked
        .iter()
        .position(|c| c.get("model").and_then(Value::as_str) == Some(model))
    {
        Some(i) => json!({ "position": i + 1, "of": ranked.len() }),
        None => Value::Null,
    }
}

pub(crate) fn handle_api_perf(req: &Request, cfg: &RouteConfig, model: &ModelHost) -> Response {
    let aspect = req.query_get("aspect").filter(|s| !s.is_empty());
    let model_filter = req.query_get("model").filter(|s| !s.is_empty());
    let domain = req.query_get("domain").filter(|s| !s.is_empty());

    if let Some(a) = aspect {
        if !ASPECTS.contains(&a) {
            return Response::json(
                400,
                &json!({ "error": format!("unknown aspect {a}"), "aspects": ASPECTS }),
            );
        }
    }
    let scores_file = cfg.state_dir.join("model-scores.jsonl");
    if !cfg.grading {
        return Response::json(
            200,
            &json!({ "grading": false, "path": scores_file.to_string_lossy() }),
        );
    }

    let at = serve_now_ms();
    let Ok(scores_info) = model.call("scores_rows", json!({})) else {
        return Response::json(500, &json!({ "error": "internal" }));
    };
    let path = scores_info
        .get("path")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| scores_file.to_string_lossy().into_owned());
    let lines = scores_info.get("lines").and_then(Value::as_u64).unwrap_or(0);
    let prior_weight = scores_info
        .get("priorWeight")
        .cloned()
        .unwrap_or_else(|| json!(3));
    let live = scores_info
        .get("live")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let domains: Vec<String> = live
        .iter()
        .filter_map(|r| r.get("domain").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .map(str::to_string)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    let Ok(report) = model.call(
        "aggregate",
        json!({ "aspect": aspect, "model": model_filter, "domain": domain, "now": at }),
    ) else {
        return Response::json(500, &json!({ "error": "internal" }));
    };
    let Ok(cost) = model.call(
        "cost_view",
        json!({ "domain": domain, "now": at, "grading": true }),
    ) else {
        return Response::json(500, &json!({ "error": "internal" }));
    };
    let Ok(overall_res) = model.call(
        "overall",
        json!({ "model": model_filter, "domain": domain, "now": at }),
    ) else {
        return Response::json(500, &json!({ "error": "internal" }));
    };
    let overall_cells = overall_res
        .get("cells")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut body = Map::new();
    body.insert("grading".into(), json!(true));
    body.insert("path".into(), json!(path));
    body.insert("lines".into(), json!(lines));
    body.insert("rows".into(), json!(live.len()));
    body.insert("priorWeight".into(), prior_weight);
    body.insert("aspects".into(), json!(ASPECTS));
    body.insert("universals".into(), json!(UNIVERSAL));
    body.insert("domains".into(), json!(domains));
    body.insert(
        "filters".into(),
        report.get("filters").cloned().unwrap_or_else(|| json!({})),
    );
    body.insert(
        "overall".into(),
        Value::Array(perf_views::rank_cells(
            &overall_cells,
            &cfg.cloud_suffix,
            Some(&cost),
        )),
    );
    if let Some(m) = model_filter {
        if let Ok(unfiltered) = model.call("overall", json!({ "domain": domain, "now": at })) {
            let ucells = unfiltered
                .get("cells")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            body.insert("rank".into(), rank_of(&ucells, m, &cfg.cloud_suffix));
        }
    }
    body.insert(
        "report".into(),
        report.get("aspects").cloned().unwrap_or_else(|| json!([])),
    );
    body.insert(
        "views".into(),
        json!({
            "coverage": perf_views::coverage(&report),
            "reliability": perf_views::reliability(&live),
            "leaders": perf_views::leaders(&report, 3, Some(&overall_cells), &cfg.cloud_suffix),
            "cost": cost,
        }),
    );
    Response::json(200, &Value::Object(body))
}
