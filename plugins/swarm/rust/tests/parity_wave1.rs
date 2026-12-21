//! Wave 1 JS 0.4.1 -> Rust behavioral parity tests (citing original JS test/source lines).

use serde_json::json;
use std::fs;

use swarm::coverage::{ReadSpan, compute_coverage, parse_read_calls};
use swarm::scheduler::reask::parse_json_detailed;
use swarm::temp_dir::swarm_temp_dir;
use swarm::wsl::paths::win_to_wsl;
use swarm::wsl::repos::ensure_clone;

/// Ported from `0.4.1:plugins/swarm/tests/coverage-wsl-index.test.mjs:23-39`.
/// Under WSL, a shard index lists Windows paths while the leaf reads them at `/mnt/<drive>/...`.
#[test]
fn coverage_wsl_index_windows_entries_match_mnt_reads() {
    let tmp = swarm_temp_dir("parity-wsl-idx-").unwrap();
    let shards = tmp.join("shards");
    fs::create_dir_all(&shards).unwrap();
    let p1 = shards.join("001-CLAUDE.md.diff");
    let p2 = shards.join("003-docs.md.diff");
    fs::write(&p1, "line\n".repeat(60)).unwrap();
    fs::write(&p2, "line\n".repeat(60)).unwrap();

    // Index lists Windows-style absolute paths (backslashes)
    let p1_win = p1.to_string_lossy().replace('/', "\\");
    let p2_win = p2.to_string_lossy().replace('/', "\\");
    let idx = shards.join("index.json");
    fs::write(
        &idx,
        serde_json::to_string(&json!({
            "entries": [
                { "path": p1_win, "lines": [[1, 50]] },
                { "path": p2_win, "lines": [[1, 50]] }
            ],
            "lanes": [[0, 1]]
        }))
        .unwrap(),
    )
    .unwrap();

    // Leaf read the files via their WSL `/mnt/<drive>/...` paths
    let p1_mnt = win_to_wsl(&p1_win, "/mnt");
    let p2_mnt = win_to_wsl(&p2_win, "/mnt");
    let mnt_reads = vec![
        ReadSpan { path: p1_mnt.clone(), start: 1, end: Some(2000) },
        ReadSpan { path: p2_mnt.clone(), start: 1, end: Some(2000) },
    ];

    let cov_idx = compute_coverage(
        &[json!({ "index": idx.to_string_lossy(), "lane": 0 })],
        &mnt_reads,
        &tmp,
    );
    assert_eq!(
        cov_idx.status, "complete",
        "Windows index entries must match /mnt reads; missed: {:?}",
        cov_idx.missed
    );
    assert_eq!(cov_idx.read, 2);

    let cov_direct = compute_coverage(
        &[json!({ "path": p1_win, "lines": [[1, 50]] })],
        &mnt_reads,
        &tmp,
    );
    assert_eq!(
        cov_direct.status, "complete",
        "direct Windows mustRead path must match /mnt read; missed: {:?}",
        cov_direct.missed
    );

    let _ = fs::remove_dir_all(&tmp);
}

/// Ported from `0.4.1:plugins/swarm/tests/coverage-codex-shapes.test.mjs:22-48` + live `nl -ba` repro.
#[test]
fn codex_coverage_counts_nl_ba_and_wsl_mnt_paths_without_exists_gate() {
    let tmp = swarm_temp_dir("parity-codex-nl-").unwrap();
    let plan = "/mnt/c/code/CLAUDE/repos/aegis-noir/plans/visual-language.md";
    let test_plan = "/mnt/c/code/CLAUDE/repos/aegis-noir/plans/visual-language-test-plan.md";

    let ev_nl1 = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!("bash -lc \"nl -ba '{plan}'\""),
            "exit_code": 0
        }
    });
    let ev_nl2 = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!("bash -lc \"nl -b a -w 4 '{test_plan}'\""),
            "exit_code": 0
        }
    });
    let ev_sed = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!("bash -lc \"sed -n '1,260p' '{plan}'\""),
            "exit_code": 0
        }
    });

    let transcript = format!("{ev_nl1}\n{ev_nl2}\n{ev_sed}\n");
    let spans = parse_read_calls(&transcript, &tmp);
    assert_eq!(
        spans.len(),
        3,
        "expected nl -ba, nl -b a -w 4, and sed /mnt/c reads to all be counted without local is_file() gate; got {spans:?}"
    );
    assert_eq!(spans[0].path, plan);
    assert_eq!(spans[0].start, 1);
    assert_eq!(spans[0].end, None);
    assert_eq!(spans[1].path, test_plan);
    assert_eq!(spans[2].start, 1);
    assert_eq!(spans[2].end, Some(260));

    let _ = fs::remove_dir_all(&tmp);
}

/// Ensures WSL service clones set `core.filemode = false` so drvfs `/mnt/` mode bits
/// (`100644 -> 100755`) never trigger false `UNCOMMITTED_WORK`.
#[test]
fn wsl_service_clone_sets_core_filemode_false() {
    use std::process::Command;

    let tmp = swarm_temp_dir("parity-filemode-").unwrap();
    let clone_root = tmp.join("clones");
    fs::create_dir_all(&clone_root).unwrap();
    let physical = ensure_clone("aegis-noir-1234", "C:/code/aegis-noir", &clone_root, true).unwrap();

    let out = Command::new("git")
        .args(["config", "--local", "--get", "core.filemode"])
        .current_dir(&physical)
        .output()
        .unwrap();
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "false",
        "WSL service clone must set core.filemode=false to prevent drvfs mode-only drift"
    );

    let _ = fs::remove_dir_all(&tmp);
}

/// Ported from `0.4.1:plugins/swarm/src/reask-file.mjs:12-22`:
/// fenced JSON surrounded by prose must still be extracted cleanly.
#[test]
fn reask_extracts_fenced_json_inside_prose() {
    let prose = "Here is the requested JSON:\n```json\n{\"items\": [1, 2], \"ok\": true}\n```\nHope that helps!";
    let val = parse_json_detailed(prose).value.expect("fenced JSON inside prose must parse");
    assert_eq!(val["ok"], json!(true));
    assert_eq!(val["items"], json!([1, 2]));
}
