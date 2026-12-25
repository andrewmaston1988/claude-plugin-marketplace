//! Re-running a leaf that broke a rule: the saved answer is corrected, not asked for again.
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;

use swarm::io::Io;

#[path = "common/codex_shim.rs"]
mod codex_shim;
use codex_shim::{calls, leaf, run, run_cfg, write_command, write_shim};

const TASK: &str = "ALPHA the whole task";

fn prompts(dir: &Path) -> Vec<String> {
    calls(dir).iter().map(|c| c["args"].to_string()).collect()
}

/// Runs `task` twice and returns the dispatches the second run made, and its row.
async fn rerun(dir: &Path, script: Value, first: Value, second: Value) -> (Vec<String>, Value) {
    let shim = write_shim(dir, &json!({ "alpha": script }));
    let failed = run(dir, &shim, &json!([first]), &Io::live(), false, &[]).await;
    assert!(!failed.ok, "the first run must fail: {}", failed.summary);
    let before = calls(dir).len();
    let again = run(dir, &shim, &json!([second]), &Io::live(), false, &[]).await;
    (prompts(dir).split_off(before), again.summary["tasks"][0].clone())
}

fn with_returns(dir: &Path, prompt: &str) -> Value {
    let mut t = leaf(dir, "a", prompt);
    t["returns"] = json!({ "type": "object", "required": ["n"] });
    t
}

#[tokio::test]
async fn a_leaf_that_broke_its_schema_is_sent_only_the_correction() {
    let dir = swarm::temp_dir::swarm_temp_dir("correct-schema-").unwrap();
    let t = with_returns(&dir, TASK);
    let script = json!(["answer:no", "answer:no", "answer:no", "answer:no", "answer:{\"n\":1}"]);
    let (sent, row) = rerun(&dir, script, t.clone(), t).await;
    assert_eq!(row["state"], "ok", "{row}");
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert!(!sent[0].contains(TASK), "the whole task was sent again: {}", sent[0]);
    assert!(sent[0].contains("resume"), "{}", sent[0]);
    // The first run's four answers and this correction, at two tokens each.
    assert_eq!(row["tokens"]["output"], 5, "the leaf keeps what its first answers cost: {row}");
}

#[tokio::test]
async fn a_changed_task_is_sent_whole() {
    let dir = swarm::temp_dir::swarm_temp_dir("correct-changed-").unwrap();
    let script = json!(["answer:no", "answer:no", "answer:no", "answer:no", "answer:{\"n\":1}"]);
    let changed = "ALPHA a different task";
    let (sent, row) =
        rerun(&dir, script, with_returns(&dir, TASK), with_returns(&dir, changed)).await;
    assert_eq!(row["state"], "ok", "{row}");
    assert!(sent[0].contains(changed), "{}", sent[0]);
}

#[tokio::test]
async fn a_failed_check_is_judged_again_on_the_saved_answer() {
    let dir = swarm::temp_dir::swarm_temp_dir("correct-check-").unwrap();
    let checker = dir.join("check.mjs");
    fs::write(&checker, "console.log('add a total'); process.exit(1);").unwrap();
    let mut t = leaf(&dir, "a", TASK);
    t["check"] = json!(["node", checker.to_string_lossy(), "{output}"]);
    let shim = write_shim(&dir, &json!({ "alpha": [] }));
    let tasks = json!([t]);
    assert!(!run(&dir, &shim, &tasks, &Io::live(), false, &[]).await.ok);
    let before = calls(&dir).len();
    // A repaired checker accepts the saved answer without another dispatch.
    fs::write(&checker, "process.exit(0);").unwrap();
    let again = run(&dir, &shim, &tasks, &Io::live(), false, &[]).await;
    assert!(again.ok, "{}", again.summary);
    assert_eq!(calls(&dir).len(), before, "the saved answer was asked for again");
    assert_eq!(again.summary["tasks"][0]["output"], "worked");
}

#[tokio::test]
async fn a_leaf_that_read_nothing_is_sent_only_what_it_missed() {
    let dir = swarm::temp_dir::swarm_temp_dir("correct-coverage-").unwrap();
    let doc = dir.join("rules.md");
    fs::write(&doc, "one\ntwo\nthree\n").unwrap();
    let doc = doc.to_string_lossy().replace('\\', "/");
    let mut t = leaf(&dir, "a", TASK);
    t["mustRead"] = json!([doc]);
    let read = format!("read:{doc}#1,3");
    let script = json!(["ok", "ok", "ok", "ok", "ok", read]);
    let (sent, row) = rerun(&dir, script, t.clone(), t).await;
    assert_eq!(row["state"], "ok", "{row}");
    assert!(!sent[0].contains(TASK), "the whole task was sent again: {}", sent[0]);
}

#[tokio::test]
async fn a_leaf_with_uncommitted_work_is_only_asked_to_commit() {
    let dir = swarm::temp_dir::swarm_temp_dir("correct-commit-").unwrap();
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    for args in [
        &["init", "-q"][..],
        &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"][..],
    ] {
        assert!(Command::new("git").args(args).current_dir(&repo).status().unwrap().success());
    }
    let mut t = leaf(&dir, "a", TASK);
    t["cwd"] = json!(repo.to_string_lossy().replace('\\', "/"));
    t["worktreeName"] = json!("own");
    t["allowedTools"] = json!("Read,Edit,Write,Bash");
    let (sent, row) =
        rerun(&dir, json!(["leave", "ok", "leave-committed"]), t.clone(), t).await;
    assert_eq!(row["state"], "ok", "{row}");
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert!(!sent[0].contains(TASK), "the whole task was sent again: {}", sent[0]);
}

#[tokio::test]
async fn a_quota_failure_reports_its_class_and_reset_in_the_closing_block() {
    let dir = swarm::temp_dir::swarm_temp_dir("closing-quota-").unwrap();
    let shim = write_shim(&dir, &json!({ "alpha": ["quota:usage limit reached. Try again at 9:58 PM."] }));
    let out = run(&dir, &shim, &json!([leaf(&dir, "a", TASK)]), &Io::live(), false, &[]).await;
    let row = &out.summary["tasks"][0];
    assert_eq!(row["failureClass"], "quota", "{row}");
    assert_eq!(row["quotaResetsAt"], "9:58 PM", "{row}");
    assert!(out.closing_text.contains("re-run after 9:58 PM"), "{}", out.closing_text);
    assert!(out.closing_text.contains("a [quota]"), "{}", out.closing_text);
}

#[tokio::test]
async fn the_closing_block_names_tokens_refuted_citations_cut_prompts_and_owed_grades() {
    let dir = swarm::temp_dir::swarm_temp_dir("closing-all-").unwrap();
    let cite = r#"answer:{"findings":[{"file":"gone.rs","line":1,"quote":"no such text here"}]}"#;
    let shim = write_shim(&dir, &json!({ "alpha": [cite, cite, "big"] }));
    let item = json!({
        "type": "object", "required": ["file", "line", "quote"],
        "properties": {
            "file": { "type": "string" }, "line": { "type": "integer" }, "quote": { "type": "string" }
        }
    });
    let mut find = leaf(&dir, "find", "ALPHA find");
    find["returns"] = json!({
        "type": "object", "required": ["findings"],
        "properties": { "findings": { "type": "array", "items": item } }
    });
    let mut write = leaf(&dir, "write", "ALPHA write");
    write["after"] = json!(["find"]);
    let mut read = leaf(&dir, "read", "ALPHA read {{result:write}}");
    read["after"] = json!(["write"]);
    let extra = json!({ "grading": { "enabled": true } });
    let out = run_cfg(&dir, &shim, &json!([find, write, read]), &Io::live(), false, &[], &extra)
        .await
        .unwrap();
    let text = &out.closing_text;
    assert!(out.ok, "{text}");
    assert!(text.contains("tokens: 8 (input 4 · output 4)"), "{text}");
    assert!(text.contains("find: 1 of 1 citations could not be verified"), "{text}");
    assert!(text.contains("read: {{result:write}} inlined 4000 of 10000 chars"), "{text}");
    assert!(text.contains("3 results are awaiting grading"), "{text}");
    assert_eq!(out.summary["truncations"][0]["kind"], "prompt", "{}", out.summary);
    assert!(out.summary.get("gradeable").is_none(), "grading debt is never stored");
}

/// A good first answer that quotes "429"; `RESUMED` is what the correction ends with.
const CORRECTED_SHIM: &str = r#"
const again = process.argv.some((a) => a.includes("resume"));
const say = (x) => console.log(JSON.stringify(x));
say({ type: "system", subtype: "init", session_id: "c-1", model: "claude-sonnet-5-6" });
say({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "429 rate limit" }] } });
const usage = { input_tokens: 1, output_tokens: 1 };
if (again) { say({ type: "result", is_error: true, num_turns: 1, usage, ...RESUMED }); process.exitCode = 1; }
else say({ type: "result", subtype: "success", result: "worked", num_turns: 1, usage });
"#;

#[tokio::test]
async fn a_failed_correction_is_named_by_its_own_end_not_by_words_the_first_answer_quoted() {
    for (resumed, state) in [
        (r#"{ subtype: "error_max_structured_output_retries" }"#, "failed"),
        (r#"{ subtype: "error_during_execution", result: "429 rate limit" }"#, "rate-limited"),
    ] {
        let dir = swarm::temp_dir::swarm_temp_dir("spend-correction").unwrap();
        let claude = write_command(&dir, "claude_shim", &CORRECTED_SHIM.replace("RESUMED", resumed));
        let checker = dir.join("check.mjs");
        fs::write(&checker, "console.log('add a total'); process.exit(1);").unwrap();
        let mut task = leaf(&dir, "one", TASK);
        task["provider"] = json!("claude");
        task["model"] = json!("claude-sonnet-5-6");
        task["check"] = json!(["node", checker.to_string_lossy(), "{output}"]);
        let shim = write_shim(&dir, &json!({}));
        let extra = json!({ "claudePath": claude.to_string_lossy(), "retry": { "backoffMs": 0 } });
        let out = run_cfg(&dir, &shim, &json!([task]), &Io::live(), false, &[], &extra).await.unwrap();
        assert_eq!(out.summary["tasks"][0]["state"], state, "{}", out.summary);
        let _ = fs::remove_dir_all(&dir);
    }
}
