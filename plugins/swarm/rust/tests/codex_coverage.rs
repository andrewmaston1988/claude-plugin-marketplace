use serde_json::json;
use std::fs;

use swarm::coverage::{compute_coverage, parse_read_calls};
use swarm::temp_dir::swarm_temp_dir;

#[test]
fn windows_codex_pwsh_get_content_and_windowed_slices_satisfy_must_read() {
    let tmp = swarm_temp_dir("codex-cov-").unwrap();
    let file_a = tmp.join("alpha.rs");
    let file_b = tmp.join("beta.rs");
    let file_c = tmp.join("gamma.rs");
    fs::write(&file_a, (1..=20).map(|i| format!("line {i}\n")).collect::<String>()).unwrap();
    fs::write(&file_b, (1..=30).map(|i| format!("line {i}\n")).collect::<String>()).unwrap();
    fs::write(&file_c, (1..=10).map(|i| format!("line {i}\n")).collect::<String>()).unwrap();

    let a_slash = file_a.to_string_lossy().replace('\\', "/");
    let b_slash = file_b.to_string_lossy().replace('\\', "/");
    let tmp_slash = tmp.to_string_lossy().replace('\\', "/");

    // Mirrors real Codex Windows transcript from review-visual-language find-plan.log
    let ev1 = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!(
                "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command \"Get-Content -Raw -LiteralPath '{a_slash}'\""
            ),
            "exit_code": 0
        }
    });
    // Windowed 0-based PowerShell slice taught by leaf_notices.rs (`[0..14]` = lines 1..=15)
    let ev2 = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!(
                "powershell.exe -NoProfile -NonInteractive -Command \"@(Get-Content -LiteralPath '{b_slash}')[0..14]\""
            ),
            "exit_code": 0
        }
    });
    // PowerShell variable + Join-Path + Get-Content
    let ev3 = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!(
                "pwsh -Command \"$root = '{tmp_slash}'; Get-Content -LiteralPath (Join-Path $root 'gamma.rs')\""
            ),
            "exit_code": 0
        }
    });
    // Non-zero exit must NOT count
    let ev_fail = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!(
                "\"C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe\" -Command \"Get-Content -Raw -LiteralPath '{b_slash}'\""
            ),
            "exit_code": 1
        }
    });

    let transcript = format!("{ev1}\n{ev2}\n{ev3}\n{ev_fail}\n");
    let spans = parse_read_calls(&transcript, &tmp);
    assert_eq!(spans.len(), 3, "expected 3 successful PowerShell reads, got {spans:?}");

    let must_read = vec![
        json!(a_slash),
        json!({ "path": b_slash, "start": 1, "end": 15 }),
        json!("gamma.rs"),
    ];
    let cov = compute_coverage(&must_read, &spans, &tmp);
    assert_eq!(cov.status, "complete", "missed: {:?}", cov.missed);
    assert_eq!(cov.read, 3);
    assert_eq!(cov.required, 3);

    // Asking for lines 1..=30 of beta.rs must still be incomplete (only 1..=15 read)
    let cov_partial = compute_coverage(
        &[json!({ "path": b_slash, "start": 1, "end": 30 })],
        &spans,
        &tmp,
    );
    assert_eq!(cov_partial.status, "incomplete");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn codex_handles_escaped_quotes_utf8_and_40kb_middle_truncation() {
    let tmp = swarm_temp_dir("codex-cov-edge-").unwrap();
    let apostrophe = tmp.join("it's.rs");
    let big = tmp.join("big.rs");
    fs::write(&apostrophe, "fn ok() {}\n").unwrap();
    let big_content: String = (1..=1200)
        .map(|i| format!("// line {i:04} padding_padding_padding_padding_padding_padding\n"))
        .collect();
    assert!(big_content.len() > 40_000);
    fs::write(&big, &big_content).unwrap();

    let ap_escaped = apostrophe.to_string_lossy().replace('\\', "/").replace('\'', "''");
    let big_slash = big.to_string_lossy().replace('\\', "/");

    let ev_ap = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!("pwsh -Command \"Get-Content -Raw -LiteralPath '{ap_escaped}'\""),
            "exit_code": 0
        }
    });
    // Non-ASCII inside @(...) must not panic on UTF-8 byte boundaries
    let ev_utf8 = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": "pwsh -Command \"@(日本語日本語)[0..1]\"",
            "exit_code": 0
        }
    });
    // > 40 KB aggregated_output: middle lines (e.g. 550-650) are truncated and must NOT be credited
    let ev_big = json!({
        "type": "item.completed",
        "item": {
            "type": "command_execution",
            "command": format!("pwsh -Command \"Get-Content -Raw -LiteralPath '{big_slash}'\""),
            "aggregated_output": big_content,
            "exit_code": 0
        }
    });

    let transcript = format!("{ev_ap}\n{ev_utf8}\n{ev_big}\n");
    let spans = parse_read_calls(&transcript, &tmp);

    let cov_ap = compute_coverage(&[json!(apostrophe.to_string_lossy())], &spans, &tmp);
    assert_eq!(cov_ap.status, "complete", "''-escaped path must be credited");

    let cov_mid = compute_coverage(&[json!({ "path": big_slash, "start": 550, "end": 650 })], &spans, &tmp);
    assert_eq!(
        cov_mid.status, "incomplete",
        "middle lines truncated past 40 KB must NOT be credited"
    );

    let cov_head = compute_coverage(&[json!({ "path": big_slash, "start": 1, "end": 50 })], &spans, &tmp);
    assert_eq!(cov_head.status, "complete", "head lines within 20 KB must be credited");

    let _ = fs::remove_dir_all(&tmp);
}
