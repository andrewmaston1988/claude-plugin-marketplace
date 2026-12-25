use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde_json::{Map, Value, json};

use crate::aspects::{ASPECTS, UNIVERSAL};
use crate::http::{Request, Response};
use crate::serve::model::ModelHost;
use crate::serve::perf_views;
use crate::serve::routes::RouteConfig;
use crate::serve::{serve_clock_override, serve_now_ms};

const MAX_CACHE_ENTRIES: usize = 32;
const TIME_BUCKET_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    kind: &'static str,
    grading: bool,
    cloud_suffix: String,
    aspect: Option<String>,
    model: Option<String>,
    domain: Option<String>,
    stamp: [(u128, u64); 5],
    clock_bucket: i64,
}

#[derive(Default)]
pub struct PerfCache {
    entries: Mutex<HashMap<CacheKey, Response>>,
}

impl PerfCache {
    pub fn new() -> Self {
        Self::default()
    }

    fn get(&self, key: &CacheKey) -> Option<Response> {
        self.entries.lock().ok()?.get(key).cloned()
    }

    fn insert(&self, key: CacheKey, resp: Response) {
        if let Ok(mut map) = self.entries.lock() {
            if map.len() >= MAX_CACHE_ENTRIES && !map.contains_key(&key) {
                map.clear();
            }
            map.insert(key, resp);
        }
    }
}

fn file_stamp(path: &Path) -> (u128, u64) {
    let Ok(meta) = fs::metadata(path) else {
        return (0, 0);
    };
    let nanos = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (nanos, meta.len())
}

fn state_stamp(state_dir: &Path) -> ([(u128, u64); 5], i64) {
    let stamp = [
        file_stamp(&state_dir.join("model-scores.jsonl")),
        file_stamp(&state_dir.join("usage-history.jsonl")),
        file_stamp(&state_dir.join("rate-cards.json")),
        file_stamp(&state_dir.join("models-cache.json")),
        file_stamp(&state_dir.join("config.json")),
    ];
    let clock_bucket = match serve_clock_override() {
        Some(fixed) => fixed,
        None => serve_now_ms() / TIME_BUCKET_MS,
    };
    (stamp, clock_bucket)
}

pub(crate) fn handle_api_cost(
    cfg: &RouteConfig,
    model: &ModelHost,
    cache: &PerfCache,
) -> Response {
    let (stamp, clock_bucket) = state_stamp(&cfg.state_dir);
    let key = CacheKey {
        kind: "cost",
        grading: cfg.grading,
        cloud_suffix: cfg.cloud_suffix.clone(),
        aspect: None,
        model: None,
        domain: None,
        stamp,
        clock_bucket,
    };
    if let Some(hit) = cache.get(&key) {
        return hit;
    }
    match model.call("cost_view", json!({ "grading": cfg.grading })) {
        Ok(mut v) => {
            if let Some(obj) = v.as_object_mut() {
                obj.insert("grading".into(), Value::Bool(cfg.grading));
            }
            let resp = Response::json(200, &v);
            cache.insert(key, resp.clone());
            resp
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

pub(crate) fn handle_api_perf(
    req: &Request,
    cfg: &RouteConfig,
    model: &ModelHost,
    cache: &PerfCache,
) -> Response {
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

    let (stamp, clock_bucket) = state_stamp(&cfg.state_dir);
    let key = CacheKey {
        kind: "perf",
        grading: cfg.grading,
        cloud_suffix: cfg.cloud_suffix.clone(),
        aspect: aspect.map(str::to_string),
        model: model_filter.map(str::to_string),
        domain: domain.map(str::to_string),
        stamp,
        clock_bucket,
    };
    if let Some(hit) = cache.get(&key) {
        return hit;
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
            "reliability": perf_views::reliability(&live, domain),
            "leaders": perf_views::leaders(&report, 3, Some(&overall_cells), &cfg.cloud_suffix),
            "cost": cost,
        }),
    );
    let resp = Response::json(200, &Value::Object(body));
    cache.insert(key, resp.clone());
    resp
}
