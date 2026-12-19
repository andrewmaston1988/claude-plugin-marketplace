mod common;

use common::{Install, run};
use serde_json::{Value, json};

fn decision(host: &str, stdout: &[u8]) -> Value {
    if stdout.is_empty() {
        return json!("allow");
    }
    let value: Value = serde_json::from_slice(stdout).unwrap();
    if host == "antigravity" {
        value["decision"].clone()
    } else {
        value["hookSpecificOutput"]["permissionDecision"].clone()
    }
}

#[test]
fn shared_alias_fixture() {
    let install = Install::new();
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/bang-alias-cases.json")).unwrap();
    let mut mismatches = Vec::new();
    for case in fixture["cases"].as_array().unwrap() {
        let host = case["host"].as_str().unwrap();
        let mut hook = install.hook("PreToolUse", host, "deny");
        hook.env("SWARM_LEAF", "1");
        let output = run(hook, case["stdin"].as_str().unwrap().as_bytes());
        if !output.status.success() || decision(host, &output.stdout) != case["verdict"] {
            mismatches.push(case["name"].as_str().unwrap());
        }
    }
    assert!(
        mismatches.is_empty(),
        "alias verdict mismatches {mismatches:?}"
    );
}

#[test]
fn missing_runtime_host_answers_and_native_cli_runs_without_node() {
    let install = Install::new();

    // Native CLI (`usage`) runs directly in Rust even with an empty PATH (no node).
    let mut cli = install.launcher();
    cli.arg("--plugin-root")
        .arg(&install.0)
        .arg("--state-dir")
        .arg(install.0.join("state"))
        .arg("usage")
        .env("HOME", &install.0)
        .env("USERPROFILE", &install.0)
        .env("SWARM_CREDENTIALS", install.0.join("missing-credentials.json"))
        .env("SWARM_IMPL_TRACE", "1");
    let output = run(cli, b"");
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stderr).contains("swarm-impl: rust usage"));

    // Default state-root and executable-relative plugin-root discovery (no explicit flags).
    let mut implicit = install.launcher();
    implicit
        .arg("list")
        .env("HOME", &install.0)
        .env("USERPROFILE", &install.0)
        .env_remove("SWARM_HOME")
        .env("SWARM_IMPL_TRACE", "1");
    let imp_out = run(implicit, b"");
    assert!(
        imp_out.status.success(),
        "implicit root discovery failed: {}",
        String::from_utf8_lossy(&imp_out.stderr)
    );
    assert!(String::from_utf8_lossy(&imp_out.stderr).contains("swarm-impl: rust list"));

    // Unknown hook target falls back to the host's posture with the missing-binary message (never Node 22).
    for (event, expected) in [
        ("PreToolUse", json!({"decision": "allow"})),
        ("PostToolUse", json!({})),
        ("SessionStart", json!({})),
        ("Stop", json!({"decision": "allow"})),
    ] {
        let output = run(install.hook(event, "antigravity", "allow"), b"");
        assert!(output.status.success());
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            expected
        );
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert_eq!(stderr.lines().count(), 1);
        assert!(stderr.contains("native binary is required"));
        assert!(!stderr.contains("Node 22"));
    }

    for (leaf, guard) in [(false, Some("guard")), (true, None), (true, Some("guard"))] {
        let mut hook = install.hook("PreToolUse", "claude", "deny");
        hook.env("SWARM_LEAF", if leaf { "1" } else { "0" });
        if let Some(guard) = guard {
            hook.env("SWARM_LEAF_GUARD", guard);
        }
        let output = run(hook, b"{}");
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        if leaf && guard.is_some() {
            let value: Value = serde_json::from_slice(&output.stdout).unwrap();
            let deny = &value["hookSpecificOutput"];
            assert_eq!(deny["hookEventName"], "PreToolUse");
            assert_eq!(deny["permissionDecision"], "deny");
            let reason = deny["permissionDecisionReason"].as_str().unwrap();
            assert!(reason.contains("native binary is required") && reason.contains("guard"));
            assert!(!reason.contains("Node 22"));
        } else {
            assert!(output.stdout.is_empty());
        }
    }
}
