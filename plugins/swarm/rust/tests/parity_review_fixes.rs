//! Strict RED-first tests for all P0 & P1 findings from PR #594 adversarial review.

use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

use swarm::coverage::{CoverageGap, coverage_error_lines, parse_read_calls_for};
use swarm::manifest::normalize::{NormalizeCtx, normalize_tasks};
use swarm::results::render::is_failed_state;
use swarm::serve::log::DaemonLog;
use swarm::serve::model::ModelHost;
use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::plugin_copy::{COMPLETE_MARKER, ensure_plugin_copy};

#[test]
fn p0_1_is_failed_state_shared_and_covers_all_non_ok_terminal_states() {
    for st in ["failed", "blocked", "quota", "rate-limited", "failed:timeout", "failed:stopped"] {
        assert!(is_failed_state(st), "{st} must be recognized as failed");
    }
    for st in ["ok", "skipped", "pending", "running", "retrying"] {
        assert!(!is_failed_state(st), "{st} must not be recognized as failed");
    }
}

#[test]
fn p0_2_antigravity_startline_gt_1_without_endline_and_oversized_single_line() {
    let tmp = swarm_temp_dir("parity-rev-agy-").unwrap();
    let f = tmp.join("long.txt");
    fs::write(&f, "line\n".repeat(600)).unwrap();
    let fp = f.to_string_lossy().into_owned();

    // StartLine=500, no EndLine, output says "20 lines, 100 bytes" -> must credit 500..=519, NOT drop!
    let tx = [
        json!({"event":"init"}).to_string(),
        json!({"event":"step_update","step_update":{
            "step_type":"tool","tool_name":"read_file","state":"DONE",
            "tool_info":{"output":"20 lines, 100 bytes","parameters":{"Path":fp,"StartLine":500}}
        }}).to_string(),
    ].join("\n");
    let spans = parse_read_calls_for(&tx, "antigravity", &tmp).unwrap();
    assert_eq!(spans.len(), 1, "StartLine=500 with '20 lines' output must not be dropped");
    assert_eq!((spans[0].start, spans[0].end), (500, Some(519)));

    // Single line > 46,080 bytes must still credit at least 1 line (no infinite retry loop)
    let huge = tmp.join("huge.txt");
    fs::write(&huge, format!("{}\n", "x".repeat(50_000))).unwrap();
    let hp = huge.to_string_lossy().into_owned();
    let tx_huge = [
        json!({"event":"init"}).to_string(),
        json!({"event":"step_update","step_update":{
            "step_type":"tool","tool_name":"read_file","state":"DONE",
            "tool_info":{"output":"1 lines, 50001 bytes","parameters":{"Path":hp,"StartLine":1}}
        }}).to_string(),
    ].join("\n");
    let spans_huge = parse_read_calls_for(&tx_huge, "antigravity", &tmp).unwrap();
    assert_eq!(spans_huge.len(), 1, "single >46KB line must credit 1 line");
    assert_eq!((spans_huge[0].start, spans_huge[0].end), (1, Some(1)));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn p0_3_wsl_manifest_normalize_does_not_flag_https_urls_as_windows_paths() {
    let tmp = swarm_temp_dir("parity-rev-url-").unwrap();
    let mut env = HashMap::new();
    env.insert("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string());
    let cfg = json!({
        "allowedRoots": ["/home/u/code"],
        "providers": { "claude": { "enabled": true } }
    });
    let mut probed = HashSet::new();
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut stdout = Vec::new();
    let child_plans = HashMap::new();
    let mut ctx = NormalizeCtx {
        cwd: &tmp,
        results_dir: &tmp,
        home: &tmp,
        cfg: &cfg,
        env: &env,
        default_timeout_ms: 60_000,
        cache: &[],
        headroom: None,
        catalog_fetched_at: None,
        child_plans: &child_plans,
        probed_guards: &mut probed,
        errors: &mut errors,
        warnings: &mut warnings,
        stdout_lines: &mut stdout,
    };

    let raw = vec![json!({
        "id": "a",
        "provider": "claude",
        "model": "sonnet",
        "prompt": "Fetch https://example.com/api/v1 and file:///tmp/a.txt",
        "allowedTools": "Read"
    })];
    let _ = normalize_tasks(&raw, &mut ctx, &|_| "task 'a'".to_string());
    assert!(
        !warnings.iter().any(|w| w.contains("Windows drive path")),
        "https:// URLs must NOT trigger Windows drive path warning; got: {warnings:?}"
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn p1_1_cursor_resolves_relative_paths_against_base_dir() {
    let tmp = swarm_temp_dir("parity-rev-cur-").unwrap();
    let tx = [
        json!({"type":"system"}).to_string(),
        json!({"type":"tool_call","subtype":"completed","tool_call":{"readToolCall":{
            "args":{"path":"src/lib.rs"},
            "result":{"success":{"path":"src/lib.rs","content":"fn main() {}\n"}}
        }}}).to_string(),
    ].join("\n");
    let spans = parse_read_calls_for(&tx, "cursor", &tmp).unwrap();
    assert_eq!(spans.len(), 1);
    assert!(
        Path::new(&spans[0].path).is_absolute(),
        "Cursor relative path must be resolved against base_dir; got: {}",
        spans[0].path
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn p1_2_codex_coverage_error_lines_emit_shell_read_command_not_claude_read() {
    let gaps = vec![CoverageGap {
        path: "src/main.rs".to_string(),
        ranges: vec![(1, 50)],
    }];
    let lines = coverage_error_lines(&gaps, "codex");
    assert!(!lines.is_empty());
    assert!(
        !lines[0].contains("Read offset"),
        "Codex retry lines must emit a shell command, not Claude Read tool syntax; got: {}",
        lines[0]
    );
}

#[test]
fn p1_3_plugin_copy_repairs_complete_marker_with_missing_binary() {
    let tmp = swarm_temp_dir("parity-rev-pcopy-").unwrap();
    let src = tmp.join("src");
    let copies = tmp.join("copies");
    fs::create_dir_all(src.join("bin")).unwrap();
    fs::write(src.join("package.json"), r#"{"name":"swarm","version":"0.4.9"}"#).unwrap();
    fs::write(src.join("README.md"), "hello\n").unwrap();

    let (_, target, _) = ensure_plugin_copy(&src, &copies, None).unwrap();
    // Corrupt: stamp COMPLETE_MARKER while README.md and bin/swarm are missing
    fs::write(target.join(COMPLETE_MARKER), "{}").unwrap();
    fs::remove_file(target.join("README.md")).unwrap();

    let (_, target2, _) = ensure_plugin_copy(&src, &copies, None).unwrap();
    assert!(
        target2.join("README.md").exists(),
        "corrupt copy with COMPLETE_MARKER but missing binary must be repaired"
    );
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn dashboard_leaf_hydrates_missing_prompt_and_elided_output_from_output_json() {
    let tmp = swarm_temp_dir("parity-rev-dash-").unwrap();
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
    // Simulate elided on-disk result: has outputJson, no `output` key, and no `prompt` key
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
    assert_eq!(
        leaf["result"]["prompt"],
        json!("Inspect the diff carefully"),
        "dashboard leaf must hydrate prompt from manifest when absent in result JSON"
    );
    assert_eq!(
        leaf["result"]["output"],
        json!({ "findings": [{ "summary": "real bug" }] }),
        "dashboard leaf must hydrate output from outputJson when elided on disk"
    );
    let _ = fs::remove_dir_all(&tmp);
}
