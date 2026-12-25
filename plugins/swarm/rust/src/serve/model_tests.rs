use super::*;
use crate::serve::log::DaemonLog;
use crate::temp_dir::swarm_temp_dir;
use serde_json::json;
use std::fs;
use std::path::Path;

#[test]
fn serve_model_leaf_handles_digest_foreach_clones_and_strips_log_field() {
    let tmp = swarm_temp_dir("serve-model-").unwrap();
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

    let dig = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "__digest" }))
        .unwrap();
    assert_eq!(dig["found"], json!(true), "__digest leaf must resolve authored prompt");
    assert_eq!(dig["prompt"], json!("summarize everything"));

    let d1 = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "fix[2]" }))
        .unwrap();
    assert_eq!(d1["found"], json!(true), "forEach clone fix[2] must fall back to parent fix");
    assert_eq!(d1["prompt"], json!("fix item {{item}}"));

    let t6 = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "chain[1]~walk" }))
        .unwrap();
    assert_eq!(t6["found"], json!(true), "forEach clone-session chain[1]~walk must resolve");
    assert_eq!(t6["prompt"], json!("walk child step"));

    let settled = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "done" }))
        .unwrap();
    assert_eq!(settled["found"], json!(true));
    assert!(settled["result"].get("log").is_none(), "settled leaf result must strip raw `log` field");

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
fn dashboard_leaf_hydrates_missing_prompt_and_elided_output_from_output_json() {
    let tmp = swarm_temp_dir("serve-dash-").unwrap();
    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let run_dir = tmp.join("run-1");
    fs::create_dir_all(run_dir.join("results")).unwrap();
    fs::write(
        run_dir.join("manifest.json"),
        serde_json::to_string(&json!({
            "tasks": [{ "id": "walk-0", "prompt": "Inspect the diff carefully" }]
        }))
        .unwrap(),
    )
    .unwrap();
    fs::write(
        run_dir.join("results/walk-0.json"),
        serde_json::to_string(&json!({
            "id": "walk-0",
            "ok": true,
            "outputJson": { "findings": [{ "summary": "real bug" }] }
        }))
        .unwrap(),
    )
    .unwrap();

    let host = ModelHost::start(plugin_root.to_path_buf(), tmp.clone(), DaemonLog::new(&tmp));
    let leaf = host
        .call("leaf", json!({ "dir": run_dir.to_string_lossy(), "leafId": "walk-0" }))
        .unwrap();
    assert_eq!(leaf["found"], json!(true));
    assert_eq!(leaf["result"]["prompt"], json!("Inspect the diff carefully"));
    assert_eq!(leaf["result"]["output"], json!({ "findings": [{ "summary": "real bug" }] }));
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn document_pages_are_drawn_from_the_markdown_and_only_then_from_a_saved_page() {
    let tmp = swarm_temp_dir("doc-pages-").unwrap();
    fs::write(tmp.join("digest.md"), "# New look\n").unwrap();
    fs::write(tmp.join("digest.html"), "<p>saved by an older version</p>").unwrap();
    fs::write(tmp.join("report.html"), "<p>no markdown left</p>").unwrap();
    let host = ModelHost::start(tmp.clone(), tmp.clone(), DaemonLog::new(&tmp));
    let page = |method: &str| {
        let sent = host.call(method, json!({ "dir": tmp.to_string_lossy(), "name": "run-1" })).unwrap();
        sent["html"].as_str().unwrap_or_default().to_string()
    };
    assert!(page("digest_payload").contains("<h1>New look</h1>"));
    assert_eq!(page("report_payload"), "<p>no markdown left</p>");
    let _ = fs::remove_dir_all(&tmp);
}
