//! Wave 2a parity tests — Codex coverage shapes, invocation, repo-gate, common-dir,
//! write-preview, usage/banking, hooks & packaging.
//! Ported from `0.4.1:plugins/swarm/tests/codex*.test.mjs` and `coverage-codex*.test.mjs`.

use serde_json::json;
use std::fs;
use std::path::Path;

use swarm::cli::usage_codex::{build_codex_usage_reading, fetch_codex_live};
use swarm::codex_write_preview::codex_write_lines;
use swarm::config::runs_key_for;
use swarm::coverage::{parse_read_calls_for};
use swarm::invocation::{InvocationContext, build_codex_invocation};
use swarm::temp_dir::swarm_temp_dir;

#[test]
fn codex_coverage_clamps_short_and_empty_output_and_fails_closed_without_start() {
    let tmp = swarm_temp_dir("parity-codex-cov-").unwrap();
    let f = tmp.join("a.rs");
    fs::write(&f, "line1\nline2\nline3\nline4\nline5\n").unwrap();
    let fp = f.to_string_lossy().into_owned();

    // Missing thread.started / turn.started -> fail closed (None -> unparseable)
    let no_start = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!("bash -lc \"sed -n '1,5p' '{fp}'\""),
            "aggregated_output": "line1\nline2\n",
            "exit_code": 0
        }
    })
    .to_string();
    assert!(parse_read_calls_for(&no_start, "codex", &tmp).is_none());

    // Empty aggregated_output credits 0 spans; short output clamps end to actual line count
    let tx = [
        json!({"type": "thread.started"}).to_string(),
        json!({
            "type": "item.completed",
            "item": {
                "type": "command_execution",
                "command": format!("bash -lc \"sed -n '1,5p' '{fp}'\""),
                "aggregated_output": "",
                "exit_code": 0
            }
        })
        .to_string(),
        json!({
            "type": "item.completed",
            "item": {
                "type": "command_execution",
                "command": format!("bash -lc \"sed -n '1,5p' '{fp}'\""),
                "aggregated_output": "line1\nline2\n",
                "exit_code": 0
            }
        })
        .to_string(),
    ]
    .join("\n");
    let spans = parse_read_calls_for(&tx, "codex", &tmp).unwrap();
    assert_eq!(spans.len(), 1);
    assert_eq!((spans[0].start, spans[0].end), (1, Some(2)));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn codex_invocation_repo_gate_schema_and_write_roots() {
    let tmp = swarm_temp_dir("parity-codex-inv-").unwrap();
    let results = tmp.join("results");
    fs::create_dir_all(&results).unwrap();
    let report = results.join("report.md");

    // Read-only leaf gets --skip-git-repo-check once before resume and --sandbox read-only
    let empty_cfg = json!({});
    let empty_env = std::collections::HashMap::new();
    let ro = build_codex_invocation(
        &json!({
            "id": "r",
            "model": "gpt-6.1-terra",
            "cwd": tmp.to_string_lossy(),
            "allowedTools": "Read,Grep",
            "resume": "sess-1"
        }),
        "hello",
        &InvocationContext {
            config: &empty_cfg,
            env: &empty_env,
            plugin_root: tmp.as_path(),
            schema_path: None,
            additional_dirs: &[],
            executable_override: Some("codex"),
        },
    )
    .unwrap();
    let skip_positions: Vec<usize> = ro
        .argv
        .iter()
        .enumerate()
        .filter(|(_, a)| a.as_str() == "--skip-git-repo-check")
        .map(|(i, _)| i)
        .collect();
    assert_eq!(skip_positions.len(), 1, "read-only leaf must emit --skip-git-repo-check once");
    let resume_pos = ro.argv.iter().position(|a| a == "resume").unwrap();
    assert!(skip_positions[0] < resume_pos, "--skip-git-repo-check must precede resume");
    assert!(ro.argv.windows(2).any(|w| w == ["--sandbox", "read-only"]));

    // Write-capable leaf omits --skip-git-repo-check and adds parent dir of file writeRoot
    let schema_file = results.join("w.schema.json");
    let wr = build_codex_invocation(
        &json!({
            "id": "w",
            "model": "gpt-6.1-terra",
            "cwd": tmp.to_string_lossy(),
            "allowedTools": "Read,Edit",
            "returns": {"type": "object"},
            "writeRoots": [{ "path": report.to_string_lossy(), "kind": "file" }],
            "resume": "sess-2"
        }),
        "edit",
        &InvocationContext {
            config: &empty_cfg,
            env: &empty_env,
            plugin_root: tmp.as_path(),
            schema_path: Some(schema_file.as_path()),
            additional_dirs: &[],
            executable_override: Some("codex"),
        },
    )
    .unwrap();
    assert!(!wr.argv.iter().any(|a| a == "--skip-git-repo-check"));
    let schema_pos = wr.argv.iter().position(|a| a == "--output-schema").unwrap();
    let wr_resume = wr.argv.iter().position(|a| a == "resume").unwrap();
    assert!(schema_pos < wr_resume, "--output-schema must precede resume");

    // Invalid sandbox value rejected
    let bad = build_codex_invocation(
        &json!({
            "id": "b",
            "model": "gpt-6.1-terra",
            "cwd": tmp.to_string_lossy(),
            "sandbox": "danger-full-access"
        }),
        "x",
        &InvocationContext {
            config: &empty_cfg,
            env: &empty_env,
            plugin_root: tmp.as_path(),
            schema_path: None,
            additional_dirs: &[],
            executable_override: Some("codex"),
        },
    );
    assert!(bad.is_err(), "danger-full-access sandbox must be rejected");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn codex_write_preview_lines_cover_readonly_outside_cwd_and_writer() {
    let tmp = swarm_temp_dir("parity-codex-prev-").unwrap();
    let outside = swarm_temp_dir("parity-codex-out-").unwrap();
    let tasks = vec![
        json!({
            "id": "ro_out",
            "provider": "codex",
            "runner": "codex",
            "allowedTools": "Read",
            "cwd": tmp.to_string_lossy(),
            "outputDir": outside.to_string_lossy()
        }),
        json!({
            "id": "writer_out",
            "provider": "codex",
            "runner": "codex",
            "allowedTools": "Read,Write",
            "worktreeName": "writer_out",
            "cwd": tmp.to_string_lossy(),
            "outputDir": outside.to_string_lossy()
        }),
    ];
    let lines = codex_write_lines(&tasks, &json!({}));
    assert!(
        lines.iter().any(|l| l.contains("ro_out")),
        "read-only Codex task with outside-cwd outputDir must surface preview line; got: {lines:?}"
    );
    assert!(
        !lines.iter().any(|l| l.contains("writer_out")),
        "normal writer task stays silent in codex_write_lines"
    );
    let _ = fs::remove_dir_all(&tmp);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn codex_usage_b4_empty_cache_not_written_on_failure_and_partial_reading() {
    let tmp = swarm_temp_dir("parity-codex-bank-").unwrap();
    let cfg = json!({ "providers": { "codex": { "path": "nonexistent-codex-binary-xyz" } } });
    let snap = fetch_codex_live(&cfg, &tmp);
    assert_eq!(snap.provenance, "none");
    assert!(
        !tmp.join("codex-usage.json").exists(),
        "B4: failed live read with empty cache must NOT create codex-usage.json"
    );

    // Secondary window 100% -> exhausted; 99% -> not exhausted
    let rl_100 = json!({
        "rateLimitsByLimitId": {
            "codex": {
                "limitId": "codex",
                "primary": { "usedPercent": 10, "windowDurationMins": 300 },
                "secondary": { "usedPercent": 100, "windowDurationMins": 10080 }
            }
        }
    });
    let r100 = build_codex_usage_reading(Some(&rl_100), None, Some("account err".into()), 1000).unwrap();
    assert_eq!(r100["exhausted"], true);
    assert_eq!(r100["provenance"], "partial");

    let rl_99 = json!({
        "rateLimitsByLimitId": {
            "codex": {
                "limitId": "codex",
                "primary": { "usedPercent": 99, "windowDurationMins": 300 },
                "secondary": { "usedPercent": 99, "windowDurationMins": 10080 }
            }
        }
    });
    let r99 = build_codex_usage_reading(Some(&rl_99), None, None, 1000).unwrap();
    assert_eq!(r99["exhausted"], false);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn codex_hooks_runs_key_and_shipped_package_invariants() {
    assert_eq!(runs_key_for("C:/code/repo"), "C--code-repo");
    assert_eq!(runs_key_for(r"C:\code\repo"), "C--code-repo");

    let plugin_root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let codex_manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(plugin_root.join(".codex-plugin/plugin.json")).unwrap())
            .unwrap();
    let pkg_json: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(plugin_root.join("package.json")).unwrap())
            .unwrap();
    assert_eq!(codex_manifest["name"], "swarm");
    assert_eq!(codex_manifest["version"], pkg_json["version"]);
    assert_eq!(codex_manifest["hooks"], "./hooks/hooks.json");
    assert_eq!(codex_manifest["skills"], "./skills/");
    assert!(!plugin_root.join("plugin.json").exists(), "no root plugin.json");
    assert!(!plugin_root.join(".codex-plugin/skills").exists());
}
