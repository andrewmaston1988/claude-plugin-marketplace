use super::*;
use crate::temp_dir::swarm_temp_dir;
use crate::wsl::paths::{is_windows_path, win_to_wsl};
use serde_json::json;
use std::fs;

#[test]
fn claude_requires_paired_non_error_tool_result_and_caps_default_limit_at_2000() {
    let tmp = swarm_temp_dir("cov-claude-").unwrap();
    let big = tmp.join("big.rs");
    fs::write(&big, "line\n".repeat(2500)).unwrap();
    let big_str = big.to_string_lossy().into_owned();

    let tx_err = format!(
        "{}\n{}\n{}\n",
        json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":"u1","name":"Read","input":{"file_path":big_str}},
            {"type":"tool_use","id":"u2","name":"Read","input":{"file_path":big_str}}
        ]}}),
        json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"u1","is_error":true,"content":"denied"}
        ]}}),
        "not json line ignored"
    );
    let spans_err = parse_read_calls_for(&tx_err, "claude", &tmp).unwrap();
    assert!(spans_err.is_empty(), "errored and unpaired reads must credit nothing");

    let tx_ok = format!(
        "{}\n{}\n",
        json!({"type":"assistant","message":{"content":[
            {"type":"tool_use","id":"u1","name":"Read","input":{"file_path":big_str,"offset":0}}
        ]}}),
        json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"u1","content":"ok"}
        ]}})
    );
    let spans = parse_read_calls_for(&tx_ok, "claude", &tmp).unwrap();
    assert_eq!(spans.len(), 1);
    assert_eq!(spans[0].start, 1, "offset 0 clamps to 1");
    assert_eq!(spans[0].end, Some(READ_DEFAULT_LINES));

    let cov = compute_coverage(&[json!(big_str)], &spans, &tmp);
    assert_eq!(cov.status, "incomplete");
    assert_eq!(cov.credited_lines, 2000);
    assert_eq!(uncovered_lines(&cov.gaps), 500);
    assert!(cov.missed.iter().any(|m| m.ends_with(":2001-2500")));

    let empty = tmp.join("empty.rs");
    fs::write(&empty, "").unwrap();
    let cov_empty = compute_coverage(&[json!(empty.to_string_lossy())], &[], &tmp);
    assert_eq!(cov_empty.status, "complete");
    assert_eq!(cov_empty.required, 0);

    assert!(parse_read_calls_for("plain text without assistant events", "claude", &tmp).is_none());
    assert!(parse_read_calls_for("{}", "ollama", &tmp).is_none());
    let unp = compute_coverage_opt(&[json!(big_str)], None, &tmp);
    assert_eq!(unp.status, "unparseable");
    assert_eq!(unp.missed_items, 1);

    assert_eq!(merge_intervals(&[(1, 10), (11, 20), (22, 30)]), vec![(1, 20), (22, 30)]);

    let _ = fs::remove_dir_all(&tmp);
}

#[cfg(windows)]
#[test]
fn windows_coverage_matches_backslash_slash_and_case_differences() {
    let tmp = swarm_temp_dir("cov-win-").unwrap();
    let f = tmp.join("SubFile.md");
    fs::write(&f, "hello\nworld\n").unwrap();
    let back = f.to_string_lossy().replace('/', "\\");
    let fwd_lower = back.replace('\\', "/").to_ascii_lowercase();

    let cov = compute_coverage(
        &[json!(back)],
        &[ReadSpan { path: fwd_lower, start: 1, end: Some(10) }],
        &tmp,
    );
    assert_eq!(cov.status, "complete");
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn coverage_wsl_index_windows_entries_match_mnt_reads() {
    let tmp = swarm_temp_dir("wsl-idx-").unwrap();
    let shards = tmp.join("shards");
    fs::create_dir_all(&shards).unwrap();
    let p1 = shards.join("001-CLAUDE.md.diff");
    let p2 = shards.join("003-docs.md.diff");
    fs::write(&p1, "line\n".repeat(60)).unwrap();
    fs::write(&p2, "line\n".repeat(60)).unwrap();

    let p1_raw = p1.to_string_lossy().into_owned();
    let p2_raw = p2.to_string_lossy().into_owned();
    let (p1_entry, p2_entry, p1_read, p2_read) = if is_windows_path(&p1_raw) {
        let w1 = p1_raw.replace('/', "\\");
        let w2 = p2_raw.replace('/', "\\");
        (w1.clone(), w2.clone(), win_to_wsl(&w1, "/mnt"), win_to_wsl(&w2, "/mnt"))
    } else {
        (p1_raw.clone(), p2_raw.clone(), p1_raw, p2_raw)
    };
    #[cfg(unix)]
    assert_eq!(
        crate::paths::resolve_from(&tmp, r"C:\code\aegis-noir\src\main.rs"),
        std::path::PathBuf::from("/mnt/c/code/aegis-noir/src/main.rs"),
        "Unix resolve_from must translate Windows drive paths to /mnt/<drive>/..."
    );

    let idx = shards.join("index.json");
    fs::write(
        &idx,
        serde_json::to_string(&json!({
            "entries": [
                { "path": p1_entry, "lines": [[1, 50]] },
                { "path": p2_entry, "lines": [[1, 50]] }
            ],
            "lanes": [[0, 1]]
        }))
        .unwrap(),
    )
    .unwrap();

    let mnt_reads = vec![
        ReadSpan { path: p1_read, start: 1, end: Some(2000) },
        ReadSpan { path: p2_read, start: 1, end: Some(2000) },
    ];

    let cov_idx = compute_coverage(&[json!({ "index": idx.to_string_lossy(), "lane": 0 })], &mnt_reads, &tmp);
    assert_eq!(cov_idx.status, "complete", "missed: {:?}", cov_idx.missed);
    assert_eq!(cov_idx.read, 2);

    let cov_direct = compute_coverage(&[json!({ "path": p1_entry, "lines": [[1, 50]] })], &mnt_reads, &tmp);
    assert_eq!(cov_direct.status, "complete", "missed: {:?}", cov_direct.missed);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn coverage_error_lines_splits_large_ranges_into_2000_line_pages() {
    let gaps = vec![CoverageGap {
        path: "src/big.rs".to_string(),
        ranges: vec![(1, 4500)],
    }];
    let lines = coverage_error_lines(&gaps, "claude");
    assert_eq!(lines.len(), 3, "4500-line gap must split into 3 pages of <=2000; got: {lines:?}");
    assert!(lines[0].contains("offset 1") && lines[0].contains("limit 2000"));
    assert!(lines[1].contains("offset 2001") && lines[1].contains("limit 2000"));
    assert!(lines[2].contains("offset 4001") && lines[2].contains("limit 500"));
}

#[test]
fn fixture_antigravity_read_write_stdout_parses_reads() {
    let plugin_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let fx = plugin_root.join("tests/fixtures/antigravity/read-write.stdout");
    if fx.exists() {
        let raw = fs::read_to_string(&fx).unwrap();
        let spans = parse_read_calls_for(&raw, "antigravity", plugin_root);
        assert!(spans.is_some(), "antigravity read-write.stdout fixture must parse");
    }
}
