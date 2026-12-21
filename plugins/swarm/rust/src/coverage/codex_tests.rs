use crate::coverage::{CoverageGap, coverage_error_lines, parse_read_calls, parse_read_calls_for};
use crate::temp_dir::swarm_temp_dir;
use serde_json::json;
use std::fs;

#[test]
fn codex_coverage_clamps_short_and_empty_output_and_fails_closed_without_start() {
    let tmp = swarm_temp_dir("codex-cov-").unwrap();
    let f = tmp.join("a.rs");
    fs::write(&f, "line1\nline2\nline3\nline4\nline5\n").unwrap();
    let fp = f.to_string_lossy().into_owned();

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
fn codex_coverage_counts_nl_ba_and_wsl_mnt_paths_without_exists_gate() {
    let tmp = swarm_temp_dir("codex-nl-").unwrap();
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
    assert_eq!(spans.len(), 3, "expected nl -ba, nl -b a -w 4, and sed /mnt/c reads; got {spans:?}");
    assert_eq!(spans[0].path, plan);
    assert_eq!(spans[0].start, 1);
    assert_eq!(spans[0].end, None);
    assert_eq!(spans[1].path, test_plan);
    assert_eq!(spans[2].start, 1);
    assert_eq!(spans[2].end, Some(260));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn codex_coverage_error_lines_emit_shell_read_command_not_claude_read() {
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
fn codex_coverage_shapes_guards_unterminated_quote_non_shell_and_multiline() {
    let tmp = swarm_temp_dir("codex-shapes-").unwrap();
    let f = tmp.join("a.rs");
    fs::write(&f, "line1\nline2\nline3\n").unwrap();
    let fp = f.to_string_lossy().into_owned();

    let mk = |cmd: String| {
        [
            json!({"type": "thread.started"}).to_string(),
            json!({
                "type": "item.completed",
                "item": {
                    "type": "command_execution",
                    "command": cmd,
                    "aggregated_output": "line1\nline2\nline3\n",
                    "exit_code": 0
                }
            })
            .to_string(),
        ]
        .join("\n")
    };

    // Unterminated -Command quote must not credit
    let unterm = mk(format!(r#"pwsh -Command "Get-Content '{fp}""#).trim_end_matches('"').to_string());
    assert!(parse_read_calls_for(&unterm, "codex", &tmp).unwrap().is_empty(), "unterminated -Command quote must not credit");

    // Non-shell executable with -c flag must not credit
    let nonshell = mk(format!(r#"fetch.exe -c "cat '{fp}'""#));
    assert!(parse_read_calls_for(&nonshell, "codex", &tmp).unwrap().is_empty(), "non-shell exe must not credit");

    // Unwrapped (Get-Content ...)[0..0] without shell wrapper still rejected or handled consistently
    let crlf_joined = mk(format!("bash -lc \"sed -n '1,2p' '{fp}'\r\nsed -n '3,3p' '{fp}'\""));
    let spans = parse_read_calls_for(&crlf_joined, "codex", &tmp).unwrap();
    assert_eq!(spans.len(), 2, "CRLF-joined statements must parse both reads; got: {spans:?}");

    let _ = fs::remove_dir_all(&tmp);
}
