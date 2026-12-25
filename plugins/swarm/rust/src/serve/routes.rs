use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Value, json};

use crate::http::{Request, Response, percent_decode};
use crate::run_cost::{RunCost, format_cost, run_cost};
use crate::runlog;
use crate::serve::assets;
use crate::serve::estate::{self, EstateCache, filter_runs};
use crate::serve::grouping::project_grouping;
use crate::serve::model::ModelHost;
use crate::serve::routes_perf::{PerfCache, handle_api_cost, handle_api_perf};
use crate::serve::routes_template;
use crate::serve::serve_now_ms;

#[derive(Debug, Clone)]
pub struct RouteConfig {
    pub state_dir: PathBuf,
    pub token: Option<String>,
    pub ca_cert_pem: Option<String>,
    pub finished_per_project: usize,
    pub clock_ms: u64,
    pub ui_poll_ms: u64,
    pub usage_poll_ms: u64,
    pub stats_poll_ms: u64,
    pub quiet_warn_ms: i64,
    pub heartbeat_ms: i64,
    pub cloud_suffix: String,
    pub grading: bool,
    pub money: bool,
}

pub fn safe_segment(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._\[\]~-]+$").unwrap());
    !s.is_empty() && s != "." && s != ".." && re.is_match(s)
}

pub fn decode_segments(pathname: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    for part in pathname.split('/').filter(|p| !p.is_empty()) {
        let decoded = percent_decode(part)?;
        if !safe_segment(&decoded) {
            return None;
        }
        out.push(decoded);
    }
    Some(out)
}

pub fn not_found() -> Response {
    Response::json(404, &json!({ "error": "not found" }))
}

fn send_asset(req: &Request, cfg: &RouteConfig, content_type: &str, bytes: &[u8]) -> Response {
    let tokened = cfg.token.as_deref().is_some_and(|t| !t.is_empty())
        && req.query_get("t").is_some_and(|t| !t.is_empty());
    let cache = if tokened {
        "private, no-store"
    } else {
        "public, max-age=86400"
    };
    Response::text(200, content_type, bytes.to_vec()).with_cache(cache)
}

pub fn check_token(req: &Request, cfg: &RouteConfig) -> Option<Response> {
    let tok = cfg.token.as_deref().filter(|t| !t.is_empty())?;
    if req.query_get("t") != Some(tok) {
        Some(Response::json(401, &json!({ "error": "token" })))
    } else {
        None
    }
}

fn is_public_static_asset(p: &str) -> bool {
    if p == "/" || p == "/index.html" || p == "/manifest.webmanifest" || p.starts_with("/api/") {
        return false;
    }
    p.ends_with(".js")
        || p.ends_with(".css")
        || p.ends_with(".woff2")
        || p.ends_with(".svg")
        || p.ends_with(".png")
        || p.ends_with(".ico")
}

pub fn handle_request(
    req: &Request,
    cfg: &RouteConfig,
    model: &ModelHost,
    latest_rows: Option<&[Value]>,
    perf_cache: &PerfCache,
) -> Response {
    let p = req.pathname.as_str();
    if let Some(ca) = &cfg.ca_cert_pem {
        if req.method == "GET" && p == "/swarm-ca.crt" {
            return Response::text(200, "application/x-x509-ca-cert", ca.as_bytes().to_vec());
        }
    }
    if req.method == "GET" && is_public_static_asset(p) {
        if let Some(resp) = try_static_dist_route(req, cfg, p) {
            return resp;
        }
    }
    if let Some(resp) = check_token(req, cfg) {
        return resp;
    }
    if req.method != "GET" {
        return Response::json(405, &json!({ "error": "GET only" }));
    }

    match p {
        "/" | "/index.html" => match assets::index_html() {
            Ok(html) => {
                let stamped = assets::stamp_brand_urls(&html, cfg.token.as_deref());
                Response::text(200, "text/html; charset=utf-8", stamped.into_bytes())
                    .with_cache("no-cache")
            }
            Err(_) => Response::text(500, "text/plain", b"index.html missing".to_vec()),
        },
        "/manifest.webmanifest" => {
            let body = serde_json::to_vec(&assets::manifest_for(cfg.token.as_deref()))
                .unwrap_or_default();
            Response::text(200, "application/manifest+json", body)
        }
        "/api/runs" => handle_api_runs(req, cfg, model, latest_rows),
        "/api/perf" => handle_api_perf(req, cfg, model, perf_cache),
        "/api/cost" => handle_api_cost(cfg, model, perf_cache),
        "/api/usage" => {
            let cached = req.query_get("cached").as_deref() == Some("1");
            let provider = req.query_get("provider");
            match model.call(
                "usage_payload",
                json!({ "cached": cached, "provider": provider }),
            ) {
                Ok(v) => Response::json(200, &v),
                Err(_) => Response::json(500, &json!({ "error": "internal" })),
            }
        }
        _ => handle_run_route(req, cfg, model),
    }
}

fn is_hashed_bundle(p: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"-[A-Za-z0-9_-]{8}\.(js|css)$").unwrap());
    re.is_match(p)
}

fn cache_control_for_static(p: &str) -> &'static str {
    if is_hashed_bundle(p) || p.ends_with(".woff2") {
        "public, max-age=31536000, immutable"
    } else if p.ends_with(".js") || p.ends_with(".css") {
        "public, max-age=3600"
    } else {
        "public, max-age=86400"
    }
}

fn try_static_dist_route(req: &Request, cfg: &RouteConfig, p: &str) -> Option<Response> {
    if p == "/favicon.svg" {
        let bytes = assets::brand_bytes("swarm.svg")?;
        return Some(send_asset(req, cfg, "image/svg+xml", &bytes));
    }
    if p == "/swarm-32.png" {
        let bytes = assets::brand_bytes("swarm-32.png").or_else(|| assets::dist_get(p))?;
        return Some(send_asset(req, cfg, "image/png", &bytes));
    }
    if let Some(resp) = try_icon_route(req, cfg, p) {
        return Some(resp);
    }
    let bytes = assets::dist_get(p)?;
    let mime = assets::dist_mime(p);
    let cache = cache_control_for_static(p);
    Some(Response::text(200, &mime, bytes).with_cache(cache))
}

fn try_icon_route(req: &Request, cfg: &RouteConfig, p: &str) -> Option<Response> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^/icon-(maskable-)?(\d+)\.png$").unwrap());
    let caps = re.captures(p)?;
    let maskable = caps.get(1).is_some();
    let size = caps.get(2)?.as_str().parse::<u32>().ok()?;
    let allowed = if maskable {
        assets::MASKABLE_SIZES
    } else {
        assets::ICON_SIZES
    };
    if !allowed.contains(&size) {
        return Some(not_found());
    }
    let bytes = assets::icon_png(size, maskable)?;
    Some(send_asset(req, cfg, "image/png", &bytes))
}

fn handle_api_runs(
    req: &Request,
    cfg: &RouteConfig,
    model: &ModelHost,
    latest_rows: Option<&[Value]>,
) -> Response {
    let rows_owned: Vec<Value>;
    let rows: &[Value] = match latest_rows {
        Some(r) => r,
        None => {
            let deps = model.cost_deps(&cfg.cloud_suffix);
            let mut cache = EstateCache::new();
            rows_owned = estate::build_snapshot(
                &cfg.state_dir,
                &mut cache,
                serve_now_ms(),
                cfg.heartbeat_ms,
                cfg.quiet_warn_ms,
                &deps,
            )
            .0;
            &rows_owned
        }
    };
    let expanded: HashSet<String> = req.query_all("expand").into_iter().collect();
    let (picked, finished_totals) = filter_runs(rows, cfg.finished_per_project, &expanded);
    let runs: Vec<Value> = picked
        .into_iter()
        .map(|mut row| {
            if let Some(obj) = row.as_object_mut() {
                if let Some(cost_val) = obj.remove("cost") {
                    if let Ok(cost) = serde_json::from_value::<RunCost>(cost_val) {
                        obj.insert(
                            "costText".to_string(),
                            Value::String(format_cost(&cost, cfg.money)),
                        );
                    }
                }
            }
            row
        })
        .collect();
    Response::json(
        200,
        &json!({
            "runs": runs,
            "finishedTotals": Value::Object(finished_totals),
            "clockMs": cfg.clock_ms,
            "uiPollMs": cfg.ui_poll_ms,
            "usagePollMs": cfg.usage_poll_ms,
            "statsPollMs": cfg.stats_poll_ms,
            "grading": cfg.grading,
        }),
    )
}

fn handle_run_route(req: &Request, cfg: &RouteConfig, model: &ModelHost) -> Response {
    let p = req.pathname.as_str();
    if !p.starts_with("/api/runs/") || p.ends_with('/') {
        return not_found();
    }
    let Some(seg) = decode_segments(&p["/api/runs/".len()..]) else {
        return not_found();
    };
    if seg.len() < 2 {
        return not_found();
    }
    let resolved = match model.call(
        "resolve_run",
        json!({ "project": seg[0], "name": seg[1] }),
    ) {
        Ok(v) => v,
        Err(_) => return Response::json(500, &json!({ "error": "internal" })),
    };
    let dir = match resolved.get("kind").and_then(Value::as_str) {
        Some("dir") => match resolved.get("dir").and_then(Value::as_str) {
            Some(d) => d.to_string(),
            None => return not_found(),
        },
        Some("conflict") => {
            let body = resolved.get("body").cloned().unwrap_or(Value::Null);
            return Response::json(409, &body);
        }
        _ => return not_found(),
    };

    if seg.len() == 2 {
        let Some(run) = runlog::read_run_with_quiet(
            Path::new(&dir),
            serve_now_ms(),
            cfg.quiet_warn_ms,
            cfg.heartbeat_ms,
        ) else {
            return not_found();
        };
        let keys = runlog::project_keys(&cfg.state_dir);
        let grouping = project_grouping(&keys);
        let group_label = grouping.label_of(&grouping.group_of(&run.project));
        let deps = model.cost_deps(&cfg.cloud_suffix);
        let tasks_json = run.tasks_json();
        let cost_text = format_cost(&run_cost(&tasks_json, &deps), cfg.money);
        let mut obj = run.to_json();
        if let Some(map) = obj.as_object_mut() {
            map.insert("groupLabel".into(), json!(group_label));
            map.insert("costText".into(), json!(cost_text));
        }
        return Response::json(200, &obj);
    }
    match seg.get(2).map(String::as_str) {
        Some("template") if seg.len() == 3 => return routes_template::template(Path::new(&dir), cfg),
        Some("answers") if seg.len() == 3 => return routes_template::answers(Path::new(&dir), req, cfg),
        _ => {}
    }
    if seg.len() == 3 && (seg[2] == "report" || seg[2] == "digest") {
        let method = if seg[2] == "report" {
            "report_payload"
        } else {
            "digest_payload"
        };
        return match model.call(method, json!({ "dir": dir, "name": seg[1] })) {
            Ok(v) if v.get("found").and_then(Value::as_bool) == Some(true) => {
                let html = v.get("html").and_then(Value::as_str).unwrap_or("");
                Response::text(200, "text/html; charset=utf-8", html.as_bytes().to_vec())
            }
            Ok(_) => not_found(),
            Err(_) => Response::json(500, &json!({ "error": "internal" })),
        };
    }
    if seg.len() == 4 && seg[2] == "leaves" {
        let leaf_id = &seg[3];
        let run = runlog::read_run_with_quiet(
            Path::new(&dir),
            serve_now_ms(),
            cfg.quiet_warn_ms,
            cfg.heartbeat_ms,
        );
        let leaf_row = run
            .as_ref()
            .and_then(|r| r.tasks.iter().find(|t| t.id == *leaf_id));
        let stored = leaf_row.and_then(|t| crate::results::store::read_result(Path::new(&dir), &t.id));
        let superseded = runlog::result_outdated(leaf_row.map(|t| t.state.as_str()), stored.as_ref());
        return match model.call(
            "leaf",
            json!({ "dir": dir, "leafId": leaf_id, "superseded": superseded }),
        ) {
            Ok(v) if v.get("found").and_then(Value::as_bool) == Some(true) => {
                if v.get("authored").and_then(Value::as_bool) == Some(true) {
                    return Response::json(
                        200,
                        &json!({ "id": leaf_id, "prompt": v["prompt"], "authored": true }),
                    );
                }
                let mut body = v.get("result").cloned().unwrap_or_else(|| json!({}));
                let cost_text = if let Some(row) = leaf_row {
                    let deps = model.cost_deps(&cfg.cloud_suffix);
                    format_cost(
                        &run_cost(&[runlog::task_row_to_json(row)], &deps),
                        cfg.money,
                    )
                } else {
                    String::new()
                };
                if let Some(map) = body.as_object_mut() {
                    map.insert("costText".into(), json!(cost_text));
                }
                Response::json(200, &body)
            }
            Ok(_) => not_found(),
            Err(_) => Response::json(500, &json!({ "error": "internal" })),
        };
    }
    not_found()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_segment_rejects_traversal_and_separators() {
        assert!(safe_segment("C--code-x"));
        assert!(safe_segment("sweep-1"));
        assert!(!safe_segment("."));
        assert!(!safe_segment(".."));
        assert!(!safe_segment("a/b"));
        assert!(!safe_segment("a\\b"));
        assert!(decode_segments("a/%2e%2e/b").is_none());
    }

    #[test]
    fn token_auth_gates_root_and_api_while_static_assets_and_valid_token_pass() {
        use std::collections::HashMap;
        let tmp = std::env::temp_dir().join(format!("swarm-routes-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&tmp);
        let cfg = RouteConfig {
            state_dir: tmp.clone(),
            token: Some("secret-tok".to_string()),
            ca_cert_pem: None,
            finished_per_project: 5,
            clock_ms: 1000,
            ui_poll_ms: 5000,
            usage_poll_ms: 60000,
            stats_poll_ms: 60000,
            quiet_warn_ms: 60000,
            heartbeat_ms: 15000,
            cloud_suffix: ":cloud".to_string(),
            grading: true,
            money: false,
        };
        let dlog = crate::serve::log::DaemonLog::new(&tmp);
        let model = ModelHost::start(tmp.clone(), tmp.clone(), dlog);
        let cache = PerfCache::new();
        let make_req = |path: &str, tok: Option<&str>| Request {
            method: "GET".to_string(),
            raw_url: match tok {
                Some(t) => format!("{path}?t={t}"),
                None => path.to_string(),
            },
            version: "HTTP/1.1".to_string(),
            pathname: path.to_string(),
            query: match tok {
                Some(t) => vec![("t".to_string(), t.to_string())],
                None => Vec::new(),
            },
            headers: HashMap::new(),
        };

        let r_root_unauth = handle_request(&make_req("/", None), &cfg, &model, None, &cache);
        assert_eq!(r_root_unauth.status, 401);
        let r_api_unauth = handle_request(&make_req("/api/runs", None), &cfg, &model, None, &cache);
        assert_eq!(r_api_unauth.status, 401);
        for address in ["/api/runs/p/r/template", "/api/runs/p/r/answers"] {
            assert_eq!(handle_request(&make_req(address, None), &cfg, &model, None, &cache).status, 401, "{address}");
        }

        let r_missing_js = handle_request(&make_req("/nonexistent-12345678.js", None), &cfg, &model, None, &cache);
        assert_eq!(r_missing_js.status, 401);

        let r_root_auth = handle_request(&make_req("/", Some("secret-tok")), &cfg, &model, None, &cache);
        assert_eq!(r_root_auth.status, 200);
        let r_index_auth = handle_request(&make_req("/index.html", Some("secret-tok")), &cfg, &model, None, &cache);
        assert_eq!(r_index_auth.status, 200);

        // Embedded static asset (/favicon.svg or hashed bundles when built) returns 200 without token + cache header.
        if assets::brand_bytes("swarm.svg").is_some() {
            let r_fav = handle_request(&make_req("/favicon.svg", None), &cfg, &model, None, &cache);
            assert_eq!(r_fav.status, 200);
        }
        for name in assets::dist_files() {
            if name.ends_with(".js") || name.ends_with(".css") {
                let p = format!("/{name}");
                assert!(is_hashed_bundle(&p), "expected content-hashed bundle filename: {p}");
                let resp = handle_request(&make_req(&p, None), &cfg, &model, None, &cache);
                assert_eq!(resp.status, 200, "tokenless GET {p} should return 200");
                let cc = resp
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
                    .map(|(_, v)| v.as_str());
                assert_eq!(cc, Some("public, max-age=31536000, immutable"));
            }
        }

        assert!(is_public_static_asset("/main-ABCDEF12.js"));
        assert!(is_public_static_asset("/styles-ABCDEF12.css"));
        assert!(!is_public_static_asset("/"));
        assert!(!is_public_static_asset("/index.html"));
        assert!(!is_public_static_asset("/manifest.webmanifest"));
        assert!(!is_public_static_asset("/api/runs"));

        assert_eq!(cache_control_for_static("/main-ABCDEF12.js"), "public, max-age=31536000, immutable");
        assert_eq!(cache_control_for_static("/styles-ABCDEF12.css"), "public, max-age=31536000, immutable");
        assert_eq!(cache_control_for_static("/main.js"), "public, max-age=3600");
        assert_eq!(cache_control_for_static("/logos/claude.svg"), "public, max-age=86400");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[cfg(test)]
#[path = "routes_tests.rs"]
mod extra_tests;
