//! Wave 2a parity tests — Citations (ported from `0.4.1:plugins/swarm/tests/citations.test.mjs`).

use serde_json::json;
use std::fs;

use swarm::citations::{
    annotate_citations, citation_error_lines, citation_paths, extract_schema_citations,
    is_citation_schema, verify_citations,
};
use swarm::manifest::relations::validate_task_relations;
use swarm::temp_dir::swarm_temp_dir;

fn finding_schema() -> serde_json::Value {
    json!({
        "type": "object",
        "required": ["findings"],
        "properties": {
            "findings": {
                "type": "array",
                "items": {
                    "type": "object",
                    "required": ["file", "line", "quote", "message"],
                    "properties": {
                        "file": { "type": "string" },
                        "line": { "type": "integer" },
                        "quote": { "type": "string" },
                        "message": { "type": "string" }
                    }
                }
            }
        }
    })
}

#[test]
fn citation_schema_detection_and_paths() {
    let valid = json!({
        "type": "object",
        "required": ["file", "line", "quote"],
        "properties": {
            "file": { "type": "string" },
            "line": { "type": "integer" },
            "quote": { "type": "string" },
            "extra": { "type": "boolean" }
        }
    });
    assert!(is_citation_schema(&valid));

    let num_line = json!({
        "type": "object",
        "required": ["file", "line", "quote"],
        "properties": {
            "file": { "type": "string" },
            "line": { "type": "number" },
            "quote": { "type": "string" }
        }
    });
    assert!(is_citation_schema(&num_line));

    // Missing required key or wrong type
    let missing_req = json!({
        "type": "object",
        "required": ["file", "line"],
        "properties": {
            "file": { "type": "string" },
            "line": { "type": "integer" },
            "quote": { "type": "string" }
        }
    });
    assert!(!is_citation_schema(&missing_req));

    let wrong_type = json!({
        "type": "object",
        "required": ["file", "line", "quote"],
        "properties": {
            "file": { "type": "string" },
            "line": { "type": "string" },
            "quote": { "type": "string" }
        }
    });
    assert!(!is_citation_schema(&wrong_type));

    assert_eq!(citation_paths(&valid, "output"), vec!["output"]);
    assert_eq!(
        citation_paths(&finding_schema(), "output"),
        vec!["output.findings[]"]
    );
    assert!(citation_paths(&json!({"type": "object", "properties": {"ok": {"type": "boolean"}}}), "output").is_empty());
}

#[test]
fn verify_citations_exact_whitespace_multiline_drift_and_refutations() {
    let tmp = swarm_temp_dir("parity-cites-").unwrap();
    let other = swarm_temp_dir("parity-cites-other-").unwrap();
    let outside = swarm_temp_dir("parity-cites-out-").unwrap();

    fs::create_dir_all(tmp.join("src")).unwrap();
    fs::write(
        tmp.join("src/app.rs"),
        "line1\n    fn   compute_total(x: i32) -> i32 {\nline3\nline4\nline5\nline6\nline7\n",
    )
    .unwrap();
    fs::write(other.join("fallback.rs"), "pub const FALLBACK: u32 = 42;\n").unwrap();
    fs::write(outside.join("secret.txt"), "top secret\n").unwrap();

    let schema = finding_schema();
    let mut val = json!({
        "findings": [
            // Exact match + whitespace normalization
            { "file": "src/app.rs", "line": 2, "quote": "fn compute_total(x: i32)", "message": "exact" },
            // Multi-line quote matches first line
            { "file": "src/app.rs", "line": 2, "quote": "fn compute_total(x: i32)\nignored second line", "message": "multi" },
            // +2 drift (line 4 cited, quote is on line 2 -> matchedLine 2)
            { "file": "src/app.rs", "line": 4, "quote": "fn compute_total", "message": "drift2" },
            // +3 beyond drift window -> refuted
            { "file": "src/app.rs", "line": 5, "quote": "fn compute_total", "message": "drift3" },
            // Empty quote -> refuted
            { "file": "src/app.rs", "line": 1, "quote": "   ", "message": "empty" },
            // Past EOF -> refuted
            { "file": "src/app.rs", "line": 99, "quote": "line1", "message": "eof" },
            // Missing file -> refuted
            { "file": "src/missing.rs", "line": 1, "quote": "x", "message": "missing" },
            // Path traversal outside cwd -> refuted unseen
            { "file": "../outside.txt", "line": 1, "quote": "x", "message": "escape" },
            // Absolute path outside cwd -> refuted unseen
            { "file": outside.join("secret.txt").to_string_lossy(), "line": 1, "quote": "top secret", "message": "abs-out" },
            // Second cwd fallback -> verified
            { "file": "fallback.rs", "line": 1, "quote": "FALLBACK: u32 = 42", "message": "fallback" }
        ]
    });

    let extracted = extract_schema_citations(&val, &schema, "output");
    assert_eq!(extracted.len(), 10);
    assert_eq!(extracted[0].path, "output.findings[0]");

    let res = verify_citations(&extracted, &[tmp.as_path(), other.as_path()]);
    assert_eq!(res.checked, 4, "exact + multi + drift2 + fallback should be checked");
    assert_eq!(res.drifted.len(), 1);
    assert_eq!(res.drifted[0].matched_line, 2);
    assert_eq!(res.refuted.len(), 6);
    assert!(res.refuted[0].reason.contains("searched ±2"));
    assert!(res.refuted[1].reason.contains("quote is empty"));
    assert!(res.refuted[2].reason.contains("file has 7 lines"));
    assert!(res.refuted[3].reason.contains("does not exist under the task's cwd"));
    assert!(res.refuted[4].reason.contains("outside the task's cwd"));
    assert!(res.refuted[5].reason.contains("outside the task's cwd"));

    // In-place annotation preserves every finding and stamps `citation`
    annotate_citations(&mut val, &schema, &res.verdicts);
    let findings = val["findings"].as_array().unwrap();
    assert_eq!(findings.len(), 10);
    assert_eq!(findings[0]["citation"], "verified");
    assert_eq!(findings[2]["citation"], "drift");
    assert_eq!(findings[3]["citation"], "refuted");
    assert_eq!(findings[9]["citation"], "verified");

    let _ = fs::remove_dir_all(&tmp);
    let _ = fs::remove_dir_all(&other);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn citation_error_lines_caps_at_ten_with_overflow_line() {
    let refuted: Vec<swarm::citations::CitationRefutation> = (0..13)
        .map(|i| swarm::citations::CitationRefutation {
            path: format!("output.findings[{i}]"),
            file: "a.rs".to_string(),
            line: i + 1,
            quote: "x".to_string(),
            reason: "quote not found".to_string(),
        })
        .collect();
    let lines = citation_error_lines(&refuted);
    assert_eq!(lines.len(), 11);
    assert!(lines[0].contains("correct the citation or withdraw the claim"));
    assert_eq!(lines[10], "…and 3 more");
}

#[test]
fn manifest_validates_verify_citations_boolean() {
    let tasks = vec![json!({
        "id": "a",
        "prompt": "check",
        "provider": "claude",
        "model": "sonnet",
        "verifyCitations": "yes"
    })];
    let mut errs = Vec::new();
    validate_task_relations(&tasks, &mut errs, &|_| "task 'a'".to_string(), false, None);
    assert!(
        errs.iter().any(|e| e.contains("verifyCitations") && e.contains("true or false")),
        "expected verifyCitations boolean error, got: {errs:?}"
    );
}
