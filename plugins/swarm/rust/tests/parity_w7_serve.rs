//! Wave 7 parity tests — Serve model/routes/grouping/documents/brand cache-control.
//! Ported from `0.4.1:plugins/swarm/tests/{serve,serve-documents,serve-brand,serve-install,grouping}.test.mjs`.

use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use swarm::http::server::Request;
use swarm::serve::grouping::project_grouping;
use swarm::serve::log::DaemonLog;
use swarm::serve::model::ModelHost;
use swarm::serve::routes::{RouteConfig, handle_request};
use swarm::serve::routes_perf::PerfCache;
use swarm::temp_dir::swarm_temp_dir;

#[test]
fn serve_model_leaf_handles_digest_foreach_clones_and_strips_log_field() {
    let tmp = swarm_temp_dir("parity-w7-model-").unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let run_dir = tmp.join("run-1");
    fs::create_dir_all(run_dir.join("results")).unwrap();
    fs::write(
        run_dir.join("manifest.json"),
        serde_json::to_string(&json!({
            "digest": { "model": "opus", "instructions": "summarize everything" },
            "tasks": [
                { "id": "fix", "prompt": "fix item {{item}}", "forEach": { "from": "a", "maxItems": 3 } },
                {
                    "id": "chain",
                    "forEach": { "from": "a", "maxItems": 2 },
                    "childPlan": {
                        "tasks": [
                            { "id": "walk", "prompt": "walk child step" }
                        ]
                    }
                },
                { "id": "done", "prompt": "done prompt" }
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        run_dir.join("results/done.json"),
        serde_json::to_string(&json!({
            "id": "done",
            "ok": true,
            "output": "clean answer",
            "log": "raw noisy stream log that must be stripped"
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(run_dir.join("report.md"), "# Report Only\n").unwrap();

    let host = ModelHost::start(plugin_root.to_path_buf(), tmp.clone(), DaemonLog::new(&tmp));

    // 1. __digest authored prompt must resolve (not 404)
    let dig = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "__digest" }))
        .unwrap();
    assert_eq!(dig["found"], json!(true), "__digest leaf must resolve authored prompt");
    assert_eq!(dig["prompt"], json!("summarize everything"));

    // 2. forEach clone fallback (D1): fix[2] -> fix
    let d1 = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "fix[2]" }))
        .unwrap();
    assert_eq!(d1["found"], json!(true), "forEach clone fix[2] must fall back to parent fix");
    assert_eq!(d1["prompt"], json!("fix item {{item}}"));

    // 3. forEach clone-session fallback (T6): chain[1]~walk -> chain.childPlan.walk
    let t6 = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "chain[1]~walk" }))
        .unwrap();
    assert_eq!(t6["found"], json!(true), "forEach clone-session chain[1]~walk must resolve");
    assert_eq!(t6["prompt"], json!("walk child step"));

    // 4. Settled leaf strips raw `log` field
    let settled = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "done" }))
        .unwrap();
    assert_eq!(settled["found"], json!(true));
    assert!(
        settled["result"].get("log").is_none(),
        "settled leaf result must strip raw `log` field"
    );

    // 5. digest_payload never falls back to report.md; report_payload renders report.md
    let dig_doc = host
        .call("digest_payload", json!({ "dir": run_dir.to_string_lossy(), "name": "run-1" }))
        .unwrap();
    assert_eq!(dig_doc["found"], json!(false), "digest_payload must not fall back to report.md");
    let rep_doc = host
        .call("report_payload", json!({ "dir": run_dir.to_string_lossy(), "name": "run-1" }))
        .unwrap();
    assert_eq!(rep_doc["found"], json!(true));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn serve_brand_asset_cache_control_and_icon_404() {
    let tmp = swarm_temp_dir("parity-w7-routes-").unwrap();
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

    // Tokened /swarm-32.png must send private, no-store (never public, max-age=86400)
    let resp_tok = handle_request(&make_req("/swarm-32.png", Some("s3cret")), &cfg, &model, None, &cache);
    if resp_tok.status == 200 {
        let cc = resp_tok
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
            .map(|(_, v)| v.as_str())
            .unwrap_or("");
        assert_eq!(
            cc, "private, no-store",
            "tokened /swarm-32.png must use private, no-store; got: {cc}"
        );
    }

    // Unknown icon size -> 404
    let resp_999 = handle_request(&make_req("/icon-999.png", Some("s3cret")), &cfg, &model, None, &cache);
    assert_eq!(resp_999.status, 404);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn grouping_handles_longest_prefix_and_lone_key() {
    let g = project_grouping(&[
        "C--code-claude".to_string(),
        "C--code-claude-plugin-marketplace".to_string(),
        "C--code-.worktrees-claude-plugin-marketplace-feat".to_string(),
    ]);
    assert_eq!(
        g.group_of("C--code-.worktrees-claude-plugin-marketplace-feat"),
        "C--code-claude-plugin-marketplace",
        "longest prefix must win"
    );

    let lone = project_grouping(&["C--code-solo".to_string()]);
    assert_eq!(lone.group_of("C--code-solo"), "C--code-solo");
    assert!(!lone.label_of("C--code-solo").is_empty());
}
