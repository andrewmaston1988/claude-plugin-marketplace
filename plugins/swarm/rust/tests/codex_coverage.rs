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
