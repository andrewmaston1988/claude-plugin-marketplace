use super::*;
use crate::http::server::Request;
use crate::serve::log::DaemonLog;
use crate::serve::model::ModelHost;
use crate::serve::routes_perf::PerfCache;
use crate::temp_dir::swarm_temp_dir;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[test]
fn serve_brand_asset_cache_control_and_icon_404() {
    let tmp = swarm_temp_dir("serve-routes-").unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let cfg = RouteConfig {
        state_dir: tmp.clone(),
        token: Some("s3cret".to_string()),
        ca_cert_pem: None,
        finished_per_project: 5,
        clock_ms: 1000,
        ui_poll_ms: 5000,
        usage_poll_ms: 60000,
        stats_poll_ms: 60000,
        quiet_warn_ms: 60000,
        heartbeat_ms: 15000,
        cloud_suffix: ":cloud".to_string(),
        grading: false,
        money: false,
    };
    let model = ModelHost::start(plugin_root.to_path_buf(), tmp.clone(), DaemonLog::new(&tmp));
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

    let resp_tok = handle_request(&make_req("/swarm-32.png", Some("s3cret")), &cfg, &model, None, &cache);
    assert_eq!(resp_tok.status, 200, "tokened /swarm-32.png must return 200");
    let cc = resp_tok
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
        .map(|(_, v)| v.as_str())
        .unwrap_or("");
    assert_eq!(cc, "private, no-store", "tokened /swarm-32.png must use private, no-store; got: {cc}");

    let resp_999 = handle_request(&make_req("/icon-999.png", Some("s3cret")), &cfg, &model, None, &cache);
    assert_eq!(resp_999.status, 404);

    let _ = fs::remove_dir_all(&tmp);
}
