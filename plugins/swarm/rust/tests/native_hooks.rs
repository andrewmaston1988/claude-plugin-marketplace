mod common;

use common::{Install, run};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

fn stdout_str(bytes: &[u8]) -> String {
    String::from_utf8(bytes.to_vec()).unwrap()
}

fn decision_of(stdout: &str) -> Option<String> {
    if stdout.trim().is_empty() {
        return None;
    }
    let v: Value = serde_json::from_str(stdout).unwrap();
    v["hookSpecificOutput"]["permissionDecision"]
        .as_str()
        .map(str::to_string)
}

fn has_file_named(dir: &Path, suffix: &str) -> bool {
    fn walk(cur: &Path, suffix: &str) -> bool {
        let Ok(entries) = fs::read_dir(cur) else {
            return false;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if walk(&path, suffix) {
                    return true;
                }
            } else if path
                .to_string_lossy()
                .replace('\\', "/")
                .ends_with(suffix)
            {
                return true;
            }
        }
        false
    }
    walk(dir, suffix)
}

#[test]
fn leaf_guard_decisions() {
    let install = Install::new();
    let state = install.0.join("state");
    fs::create_dir_all(&state).unwrap();

    let non_leaf = run(
        install.native_hook("PreToolUse", "claude", "deny", &state, "hooks/leaf-guard.mjs", &[]),
        b"{}",
    );
    assert!(non_leaf.status.success());
    assert!(non_leaf.stdout.is_empty());

    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/bang-alias-cases.json")).unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        if case["host"].as_str() != Some("claude") {
            continue;
        }
        let mut cmd = install.native_hook(
            "PreToolUse",
            "claude",
            "deny",
            &state,
            "hooks/leaf-guard.mjs",
            &[],
        );
        cmd.env("SWARM_LEAF", "1");
        let out = run(cmd, case["stdin"].as_str().unwrap().as_bytes());
        assert!(out.status.success(), "{}", case["name"]);
        let text = stdout_str(&out.stdout);
        if case["verdict"] == "deny" {
            assert_eq!(decision_of(&text).as_deref(), Some("deny"), "{}", case["name"]);
            assert!(text.contains("directly"), "{}", case["name"]);
        } else {
            assert!(text.is_empty(), "{}", case["name"]);
        }
    }

    let mut unparseable = install.native_hook(
        "PreToolUse",
        "claude",
        "deny",
        &state,
        "hooks/leaf-guard.mjs",
        &[],
    );
    unparseable.env("SWARM_LEAF", "1").env("SWARM_LEAF_GUARD", "exit 0");
    let out = run(unparseable, b"{not json");
    assert!(out.status.success());
    assert_eq!(decision_of(&stdout_str(&out.stdout)).as_deref(), Some("deny"));

    let sys_path = std::env::var_os("PATH").unwrap_or_default();
    let (allow_guard, deny_guard) = if cfg!(windows) {
        ("exit 0", "exit 2")
    } else {
        ("cat >/dev/null; exit 0", "cat >/dev/null; exit 2")
    };
    let payload = json!({ "tool_name": "Bash", "tool_input": { "command": "cargo test" } }).to_string();

    let mut allow_cmd = install.native_hook(
        "PreToolUse",
        "claude",
        "deny",
        &state,
        "hooks/leaf-guard.mjs",
        &[],
    );
    allow_cmd
        .env("PATH", &sys_path)
        .env("SWARM_LEAF", "1")
        .env("SWARM_LEAF_GUARD", allow_guard);
    let out = run(allow_cmd, payload.as_bytes());
    assert!(out.status.success());
    assert!(out.stdout.is_empty());

    let mut deny_cmd = install.native_hook(
        "PreToolUse",
        "claude",
        "deny",
        &state,
        "hooks/leaf-guard.mjs",
        &[],
    );
    deny_cmd
        .env("PATH", &sys_path)
        .env("SWARM_LEAF", "1")
        .env("SWARM_LEAF_GUARD", deny_guard);
    let out = run(deny_cmd, payload.as_bytes());
    assert!(out.status.success());
    assert_eq!(decision_of(&stdout_str(&out.stdout)).as_deref(), Some("deny"));
}

#[test]
fn leaf_write_guard_decisions() {
    let install = Install::new();
    let state = install.0.join("state");
    let root = install.0.join("wg-root");
    let outside = install.0.join("wg-out");
    fs::create_dir_all(&state).unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let root = Install::real_path(&root);
    let outside = Install::real_path(&outside);
    let root_s = root.to_string_lossy().to_string();

    let no_roots = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/leaf-write-guard.mjs", &[]),
        json!({ "tool_name": "Write", "tool_input": { "file_path": outside.join("a.txt") } })
            .to_string()
            .as_bytes(),
    );
    assert!(no_roots.status.success() && no_roots.stdout.is_empty());

    let inside = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/leaf-write-guard.mjs", &[&root_s]),
        json!({ "tool_name": "Write", "tool_input": { "file_path": root.join("sub").join("a.txt") } })
            .to_string()
            .as_bytes(),
    );
    assert!(inside.status.success() && inside.stdout.is_empty());

    let edit_out = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/leaf-write-guard.mjs", &[&root_s]),
        json!({ "tool_name": "Edit", "tool_input": { "file_path": outside.join("a.txt") } })
            .to_string()
            .as_bytes(),
    );
    assert!(edit_out.status.success());
    assert_eq!(decision_of(&stdout_str(&edit_out.stdout)).as_deref(), Some("deny"));

    let nb_out = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/leaf-write-guard.mjs", &[&root_s]),
        json!({ "tool_name": "NotebookEdit", "tool_input": { "notebook_path": outside.join("nb.ipynb") } })
            .to_string()
            .as_bytes(),
    );
    assert!(nb_out.status.success());
    assert_eq!(decision_of(&stdout_str(&nb_out.stdout)).as_deref(), Some("deny"));

    let mut patch_cmd = install.native_hook(
        "PreToolUse",
        "claude",
        "allow",
        &state,
        "hooks/leaf-write-guard.mjs",
        &[],
    );
    patch_cmd.env("SWARM_WRITE_GUARD_ROOTS", json!([root_s]).to_string());
    let patch_out = run(
        patch_cmd,
        json!({
            "tool_name": "apply_patch",
            "cwd": outside,
            "tool_input": { "command": "*** Begin Patch\n*** Update File: bad.txt\n*** End Patch" }
        })
        .to_string()
        .as_bytes(),
    );
    assert!(patch_out.status.success());
    assert_eq!(decision_of(&stdout_str(&patch_out.stdout)).as_deref(), Some("deny"));
}

#[test]
fn foreground_and_output_guards() {
    let install = Install::new();
    let state = install.0.join("state");
    fs::create_dir_all(&state).unwrap();

    for (leaf, payload, want_deny) in [
        (false, json!({ "tool_name": "Bash", "tool_input": { "run_in_background": true } }), false),
        (true, json!({ "tool_name": "Bash", "tool_input": { "run_in_background": true } }), true),
        (true, json!({ "tool_name": "Bash", "tool_input": { "run_in_background": false } }), false),
        (true, json!({ "tool_name": "Read", "tool_input": { "run_in_background": true } }), false),
    ] {
        let mut cmd = install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/foreground-guard.mjs", &[]);
        if leaf {
            cmd.env("SWARM_LEAF", "1");
        }
        let out = run(cmd, payload.to_string().as_bytes());
        assert!(out.status.success());
        assert_eq!(decision_of(&stdout_str(&out.stdout)).as_deref(), want_deny.then_some("deny"));
    }

    for (leaf, tool, command, want_deny) in [
        (true, "Bash", "swarm run m.json | head", false),
        (false, "Bash", "swarm run m.json | head", true),
        (false, "PowerShell", "swarm perf | Select-Object -First 5", true),
        (false, "Bash", "swarm run m.json > out.txt", false),
        (false, "Bash", r#"echo "swarm run m.json | head""#, false),
        (false, "Bash", "swarm perf >(cat)", true),
        (false, "Bash", "swarm perf || true", false),
    ] {
        let mut cmd = install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/output-guard.mjs", &[]);
        if leaf {
            cmd.env("SWARM_LEAF", "1");
        }
        let payload = json!({ "tool_name": tool, "tool_input": { "command": command } }).to_string();
        let out = run(cmd, payload.as_bytes());
        assert!(out.status.success(), "{command}");
        assert_eq!(decision_of(&stdout_str(&out.stdout)).as_deref(), want_deny.then_some("deny"), "{command}");
    }
}

#[test]
fn skill_ack_and_dispatch_gate() {
    let install = Install::new();
    let state = install.0.join("state");
    fs::create_dir_all(&state).unwrap();
    let sid = "native-session-1";

    let no_markers = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/dispatch-gate.mjs", &[]),
        json!({ "session_id": sid, "tool_name": "Bash", "tool_input": { "command": "swarm run m.json --confirm abc123", "run_in_background": true } })
            .to_string()
            .as_bytes(),
    );
    assert_eq!(decision_of(&stdout_str(&no_markers.stdout)).as_deref(), Some("deny"));

    let ack_codex = run(
        install.native_hook("PostToolUse", "claude", "allow", &state, "hooks/skill-ack.mjs", &[]),
        json!({
            "session_id": sid,
            "turn_id": "t1",
            "model": "gpt-5",
            "tool_name": "Bash",
            "tool_input": { "command": "cat plugins/swarm/skills/orchestrating-agents/SKILL.md" }
        })
        .to_string()
        .as_bytes(),
    );
    assert!(ack_codex.status.success());
    assert!(has_file_named(&state, "/grouping-ack"));

    for skill in ["swarm:swarm", "orchestrating-agents", "executing-swarms"] {
        let out = run(
            install.native_hook("PostToolUse", "claude", "allow", &state, "hooks/skill-ack.mjs", &[]),
            json!({ "session_id": sid, "tool_name": "Skill", "tool_input": { "skill": skill } })
                .to_string()
                .as_bytes(),
        );
        assert!(out.status.success());
    }
    assert!(has_file_named(&state, "/skill-ack"));

    let fg_denied = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/dispatch-gate.mjs", &[]),
        json!({ "session_id": sid, "tool_name": "Bash", "tool_input": { "command": "swarm run m.json --confirm abc123", "run_in_background": false } })
            .to_string()
            .as_bytes(),
    );
    assert_eq!(decision_of(&stdout_str(&fg_denied.stdout)).as_deref(), Some("deny"));

    let ok_confirm = run(
        install.native_hook("PreToolUse", "claude", "allow", &state, "hooks/dispatch-gate.mjs", &[]),
        json!({ "session_id": sid, "tool_name": "Bash", "tool_input": { "command": "swarm run m.json --confirm abc123", "run_in_background": true } })
            .to_string()
            .as_bytes(),
    );
    assert!(ok_confirm.status.success() && ok_confirm.stdout.is_empty());
    assert!(has_file_named(&state, "/skill-ack"));
}

#[test]
fn agent_workflow_agy_and_cursor_hooks() {
    let install = Install::new();
    let s1 = install.0.join("s1");
    let s2 = install.0.join("s2");
    fs::create_dir_all(&s1).unwrap();
    fs::create_dir_all(&s2).unwrap();

    let unpinned = run(
        install.native_hook("PreToolUse", "claude", "allow", &s1, "hooks/agent-nudge.mjs", &[]),
        json!({ "session_id": "s1", "tool_input": { "subagent_type": "Explore" } }).to_string().as_bytes(),
    );
    assert_eq!(decision_of(&stdout_str(&unpinned.stdout)).as_deref(), Some("deny"));

    let pinned = run(
        install.native_hook("PreToolUse", "claude", "allow", &s1, "hooks/agent-nudge.mjs", &[]),
        json!({ "session_id": "s1", "tool_input": { "model": "haiku" } }).to_string().as_bytes(),
    );
    assert!(pinned.stdout.is_empty());

    let wf_unarmed = run(
        install.native_hook("PreToolUse", "claude", "allow", &s1, "hooks/workflow-nudge.mjs", &[]),
        json!({ "session_id": "s1" }).to_string().as_bytes(),
    );
    assert!(wf_unarmed.stdout.is_empty());

    Install::write_file(&s2, "config.json", &json!({ "allowedRoots": ["C:/code"] }).to_string());
    let wf_armed = run(
        install.native_hook("PreToolUse", "claude", "allow", &s2, "hooks/workflow-nudge.mjs", &[]),
        json!({ "session_id": "s1" }).to_string().as_bytes(),
    );
    assert_eq!(decision_of(&stdout_str(&wf_armed.stdout)).as_deref(), Some("deny"));

    let agy_deny = run(
        install.native_hook("PreToolUse", "antigravity", "allow", &s1, "hooks/agy-hook.mjs", &["./hooks/output-guard.mjs"]),
        json!({
            "hookEventName": "PreToolUse",
            "conversationId": "conv-1",
            "toolCall": { "name": "run_command", "args": { "CommandLine": "swarm run m.json | head", "WaitMsBeforeAsync": 10000 } }
        })
        .to_string()
        .as_bytes(),
    );
    assert_eq!(serde_json::from_slice::<Value>(&agy_deny.stdout).unwrap()["decision"], "deny");

    let agy_ack = run(
        install.native_hook("PostToolUse", "antigravity", "allow", &s1, "hooks/agy-hook.mjs", &["./hooks/skill-ack.mjs"]),
        json!({
            "hookEventName": "PostToolUse",
            "conversationId": "conv-1",
            "toolCall": { "name": "read_file", "args": { "Path": "/repo/skills/swarm/SKILL.md" } }
        })
        .to_string()
        .as_bytes(),
    );
    assert!(agy_ack.status.success());
    assert!(has_file_named(&s1, "/skill-ack"));

    let cursor_deny = run(
        install.native_hook("PreToolUse", "cursor", "deny", &s1, "hooks/cursor-hook.mjs", &[]),
        json!({ "command": "git -c alias.x=!echo hi x" }).to_string().as_bytes(),
    );
    assert_eq!(cursor_deny.status.code(), Some(2));
    assert_eq!(serde_json::from_slice::<Value>(&cursor_deny.stdout).unwrap()["permission"], "deny");

    let cursor_allow = run(
        install.native_hook("PreToolUse", "cursor", "deny", &s1, "hooks/cursor-hook.mjs", &[]),
        json!({ "command": "git status" }).to_string().as_bytes(),
    );
    assert!(cursor_allow.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&cursor_allow.stdout).unwrap()["permission"], "allow");
}

#[test]
fn all_14_native_targets_run_without_node() {
    let install = Install::new();
    let state = install.0.join("state");
    fs::create_dir_all(&state).unwrap();
    let targets: Vec<String> =
        serde_json::from_str(include_str!("../../tests/fixtures/native-hook-targets.json")).unwrap();
    assert_eq!(targets.len(), 14);
    for name in &targets {
        let target = format!("hooks/{name}");
        let is_cursor = name == "cursor-hook.mjs";
        let is_agy = name == "agy-hook.mjs";
        let host = if is_cursor {
            "cursor"
        } else if is_agy {
            "antigravity"
        } else {
            "claude"
        };
        let args: &[&str] = if is_agy { &["./hooks/output-guard.mjs"] } else { &[] };
        let stdin = if is_cursor { r#"{"command":"git status"}"# } else { "{}" };
        let out = run(
            install.native_hook("PreToolUse", host, "allow", &state, &target, args),
            stdin.as_bytes(),
        );
        assert!(
            out.status.success(),
            "{name} failed without Node: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}
