//! Wave 2a parity tests — Coverage Core, Antigravity, Cursor, Win32 & mustRead validation.
//! Ported from `0.4.1:plugins/swarm/tests/{coverage,coverage-antigravity,coverage-cursor,coverage.win,must-read-result-path}.test.mjs`.

use serde_json::json;
use std::fs;

use swarm::coverage::antigravity::{
    ANTIGRAVITY_MAX_READ_BYTES, ANTIGRAVITY_MAX_READ_LINES, antigravity_range_lines,
};
use swarm::coverage::{
    READ_DEFAULT_LINES, ReadSpan, compute_coverage, compute_coverage_opt, coverage_error_lines,
    coverage_retry_block_for, merge_intervals, parse_read_calls_for, uncovered_lines,
};
use swarm::manifest::must_read::{validate_must_read, validate_result_path_reads};
use swarm::temp_dir::swarm_temp_dir;

#[test]
fn claude_requires_paired_non_error_tool_result_and_caps_default_limit_at_2000() {
    let tmp = swarm_temp_dir("parity-cov-claude-").unwrap();
    let big = tmp.join("big.rs");
    fs::write(&big, "line\n".repeat(2500)).unwrap();
    let big_str = big.to_string_lossy().into_owned();

    // 1. Unpaired Read and is_error: true Read must NOT be credited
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

    // 2. Paired Read with no limit defaults to 2000 lines, leaving 2001-2500 uncovered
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
    assert!(
        cov.missed.iter().any(|m| m.ends_with(":2001-2500")),
        "partial whole-file miss must report exact uncovered range; got: {:?}",
        cov.missed
    );

    // 3. Empty file requires 0 ranges (complete with 0 reads)
    let empty = tmp.join("empty.rs");
    fs::write(&empty, "").unwrap();
    let cov_empty = compute_coverage(&[json!(empty.to_string_lossy())], &[], &tmp);
    assert_eq!(cov_empty.status, "complete");
    assert_eq!(cov_empty.required, 0);

    // 4. Non-JSON transcript or unsupported runner fails closed as unparseable
    assert!(parse_read_calls_for("plain text without assistant events", "claude", &tmp).is_none());
    assert!(parse_read_calls_for("{}", "ollama", &tmp).is_none());
    let unp = compute_coverage_opt(&[json!(big_str)], None, &tmp);
    assert_eq!(unp.status, "unparseable");
    assert_eq!(unp.missed_items, 1);

    // 5. merge_intervals fuses adjacent ranges and keeps 1-line gap separate
    assert_eq!(merge_intervals(&[(1, 10), (11, 20), (22, 30)]), vec![(1, 20), (22, 30)]);

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn antigravity_coverage_respects_done_error_800_line_and_46080_byte_caps() {
    let tmp = swarm_temp_dir("parity-cov-agy-").unwrap();
    let long_file = tmp.join("long.txt");
    fs::write(&long_file, "a\n".repeat(1200)).unwrap();
    let dense_file = tmp.join("dense.txt");
    // 100 lines x 1000 bytes = 100,000 bytes (> 46,080 byte cap -> at most 46 lines fit)
    fs::write(&dense_file, format!("{}\n", "x".repeat(999)).repeat(100)).unwrap();

    let lf = long_file.to_string_lossy().into_owned();
    let df = dense_file.to_string_lossy().into_owned();

    let tx = [
        json!({"event":"init"}).to_string(),
        // ACTIVE must not credit
        json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"ACTIVE","tool_info":{"parameters":{"Path":lf}}}}).to_string(),
        // DONE with error must not credit
        json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"DONE","tool_info":{"error":"not found","parameters":{"Path":lf}}}}).to_string(),
        // DONE without EndLine caps at 800 lines
        json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"DONE","tool_info":{"output":"1200 lines, 2400 bytes","parameters":{"Path":lf}}}}).to_string(),
        // DONE on dense file caps at 46,080 UTF-8 bytes (46 lines of 1000 bytes)
        json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"DONE","tool_info":{"output":"100 lines, 100000 bytes","parameters":{"Path":df}}}}).to_string(),
    ].join("\n");

    let spans = parse_read_calls_for(&tx, "antigravity", &tmp).unwrap();
    assert_eq!(spans.len(), 2);
    assert_eq!(spans[0].start, 1);
    assert_eq!(spans[0].end, Some(ANTIGRAVITY_MAX_READ_LINES));
    assert_eq!(spans[1].start, 1);
    assert_eq!(spans[1].end, Some(ANTIGRAVITY_MAX_READ_BYTES / 1000));

    // Retry paging respects 800-line and 46,080-byte caps
    let pages_long = antigravity_range_lines(&lf, 1, 1200);
    assert_eq!(pages_long.len(), 2);
    assert!(pages_long[0].contains("StartLine 1 EndLine 800"));
    assert!(pages_long[1].contains("StartLine 801 EndLine 1200"));

    let pages_dense = antigravity_range_lines(&df, 1, 100);
    assert!(pages_dense.len() >= 3, "100KB dense file needs >=3 pages under 46KB cap");

    assert!(parse_read_calls_for("garbage", "antigravity", &tmp).is_none());

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn cursor_coverage_requires_completed_success_and_honors_exceeded_limit() {
    let tmp = swarm_temp_dir("parity-cov-cursor-").unwrap();
    let f = tmp.join("a.rs");
    fs::write(&f, "line\n".repeat(100)).unwrap();
    let fp = f.to_string_lossy().into_owned();

    let tx = [
        json!({"type":"system"}).to_string(),
        // started-only must credit nothing
        json!({"type":"tool_call","subtype":"started","tool_call":{"readToolCall":{"args":{"path":fp,"offset":1,"limit":100}}}}).to_string(),
        // completed with exceededLimit: true credits only content lines (2), not args.limit (100)
        json!({"type":"tool_call","subtype":"completed","tool_call":{"readToolCall":{
            "args":{"path":fp,"offset":1,"limit":100},
            "result":{"success":{"path":fp,"content":"line1\nline2\n","exceededLimit":true,"readRange":{"startLine":1,"endLine":2}}}
        }}}).to_string(),
        // completed ranged read ending on blank line credits full readRange
        json!({"type":"tool_call","subtype":"completed","tool_call":{"readToolCall":{
            "args":{"path":fp,"offset":5,"limit":2},
            "result":{"success":{"path":fp,"content":"x\n","exceededLimit":false,"readRange":{"startLine":5,"endLine":6}}}
        }}}).to_string(),
    ].join("\n");

    let spans = parse_read_calls_for(&tx, "cursor", &tmp).unwrap();
    assert_eq!(spans.len(), 2);
    assert_eq!((spans[0].start, spans[0].end), (1, Some(2)));
    assert_eq!((spans[1].start, spans[1].end), (5, Some(6)));

    let cov = compute_coverage(&[json!(fp)], &spans, &tmp);
    let retry = coverage_retry_block_for(&cov, "cursor");
    assert!(retry.contains("Call your read tool"));
    assert!(!coverage_error_lines(&cov.gaps, "cursor").is_empty());

    assert!(parse_read_calls_for("not cursor json", "cursor", &tmp).is_none());

    let _ = fs::remove_dir_all(&tmp);
}

#[cfg(windows)]
#[test]
fn windows_coverage_matches_backslash_slash_and_case_differences() {
    let tmp = swarm_temp_dir("parity-cov-win-").unwrap();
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
fn must_read_and_result_path_validation_errors() {
    let bad_tasks = vec![
        json!({"id":"empty","prompt":"p","mustRead":[]}),
        json!({"id":"comp","compute":"1","mustRead":["a.rs"]}),
        json!({"id":"badline","prompt":"p","mustRead":[{"path":"a.rs","lines":[[10,5]]}]}),
        json!({"id":"both","prompt":"p","mustRead":[{"path":"a.rs","index":"i.json"}]}),
        json!({"id":"badkey","prompt":"p","mustRead":[{"path":"a.rs","bogus":1}]}),
        json!({"id":"ghost","prompt":"p","after":[],"mustRead":["{{resultPath:ghost}}"]}),
        json!({"id":"badtpl","prompt":"p","after":["a"],"mustRead":["{{result:a}}"]}),
    ];
    let mut errs = Vec::new();
    validate_must_read(&bad_tasks, &mut errs, &|t| {
        format!("task '{}'", t["id"].as_str().unwrap_or("?"))
    });
    assert!(errs.iter().any(|e| e.contains("empty") && e.contains("mustRead is empty")));
    assert!(errs.iter().any(|e| e.contains("comp") && e.contains("needs a leaf")));
    assert!(errs.iter().any(|e| e.contains("badline")));
    assert!(errs.iter().any(|e| e.contains("both")));
    assert!(errs.iter().any(|e| e.contains("badkey") && e.contains("bogus")));
    assert!(errs.iter().any(|e| e.contains("ghost")));
    assert!(errs.iter().any(|e| e.contains("badtpl") && e.contains("only {{resultPath:<id>}}")));

    // validate_result_path_reads
    let rp_tasks = vec![
        json!({"id":"find","prompt":"find","provider":"claude","model":"sonnet"}),
        json!({"id":"verify_miss","prompt":"read {{resultPath:find}}","after":["find"],"provider":"claude","model":"sonnet"}),
        json!({"id":"verify_ok","prompt":"read {{resultPath:find}}","after":["find"],"provider":"claude","model":"sonnet","mustRead":["{{resultPath:find}}"]}),
        json!({"id":"verify_idx","prompt":"read {{resultPath:find}}","after":["find"],"provider":"claude","model":"sonnet","mustRead":[{"index":"idx.json"}]}),
        json!({"id":"verify_ollama","prompt":"read {{resultPath:find}}","after":["find"],"provider":"ollama","model":"qwen"}),
    ];
    let mut rp_errs = Vec::new();
    validate_result_path_reads(&rp_tasks, &mut rp_errs, &|t| {
        format!("task '{}'", t["id"].as_str().unwrap_or("?"))
    }, &|t| t.get("provider").and_then(|v| v.as_str()).unwrap_or("").to_string());
    assert_eq!(rp_errs.len(), 1, "only verify_miss should error; got: {rp_errs:?}");
    assert!(rp_errs[0].contains("verify_miss") && rp_errs[0].contains("{{resultPath:find}}"));
}
