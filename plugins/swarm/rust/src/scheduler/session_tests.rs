use super::*;
use crate::results::log::append_run_log;
use crate::results::store::write_result;
use crate::stream::RunnerEvent;
use crate::temp_dir::swarm_temp_dir;
use crate::tokens::Tokens;

use crate::results::lock::{claim_engine, release_engine};

fn failed(over: Value) -> Value {
    let mut row = json!({ "id": "impl", "ok": false, "provider": "claude", "model": "claude-sonnet-5-6", "output": "timed out" });
    for (k, v) in over.as_object().unwrap() {
        row[k] = v.clone();
    }
    row
}

fn choose(prior: Option<Value>, recorded: Option<(&str, &str)>, reset: Option<&str>) -> ResumeChoice {
    let dir = swarm_temp_dir("sess-choose").unwrap();
    let claim = claim_engine(&dir, 15_000, "run").unwrap();
    if let Some(p) = prior {
        write_result(&dir, "impl", &p).unwrap();
    }
    if let Some((sid, provider)) = recorded {
        append_run_log(&dir, &json!({ "id": "impl", "event": "session", "sessionId": sid, "provider": provider })).unwrap();
        append_run_log(&dir, &json!({ "id": "other", "event": "session", "sessionId": "not-mine", "provider": provider })).unwrap();
    }
    if let Some(id) = reset {
        reset_sessions(&dir, &[json!({ "id": id })], false, &[id.to_string()]).unwrap();
    }
    let task = json!({ "id": "impl", "provider": "claude", "model": "claude-sonnet-5-6" });
    let choice = choose_resume(&dir, &task);
    release_engine(&claim);
    let _ = fs::remove_dir_all(&dir);
    choice
}

fn resumed(sid: &str) -> ResumeChoice {
    ResumeChoice { session_id: Some(sid.to_string()), declined: None }
}

fn declined(why: &'static str) -> ResumeChoice {
    ResumeChoice { session_id: None, declined: Some(why) }
}

#[test]
fn failed_leaf_resumes_its_recorded_session() {
    assert_eq!(choose(Some(failed(json!({ "sessionId": "s1", "numTurns": 40 }))), None, None), resumed("s1"));
    assert_eq!(choose(Some(failed(json!({ "sessionId": "s1" }))), None, None), resumed("s1"));
}

#[test]
fn run_log_supplies_the_session_when_the_engine_died_before_settling() {
    assert_eq!(choose(None, Some(("s2", "claude")), None), resumed("s2"));
    assert_eq!(choose(Some(failed(json!({}))), Some(("s2", "claude")), None), resumed("s2"));
}

#[test]
fn a_newer_logged_session_outranks_an_older_settled_result() {
    let old = |turns: u64| Some(failed(json!({ "sessionId": "old", "numTurns": turns })));
    assert_eq!(choose(old(5), Some(("new", "claude")), None), resumed("new"));
    assert_eq!(choose(old(0), Some(("new", "claude")), None), resumed("new"));
}

#[test]
fn a_leaf_with_nothing_to_continue_starts_cold_without_claiming_a_decline() {
    assert_eq!(choose(None, None, None), ResumeChoice::default());
    assert_eq!(choose(Some(failed(json!({ "ok": true, "sessionId": "s1" }))), None, None), ResumeChoice::default());
    assert_eq!(choose(Some(failed(json!({ "sessionId": "s1" }))), Some(("s1", "claude")), Some("impl")), ResumeChoice::default());
}

#[test]
fn another_providers_session_and_a_zero_turn_session_are_declined() {
    assert_eq!(choose(None, Some(("s3", "codex")), None), declined("provider-changed"));
    assert_eq!(choose(Some(failed(json!({ "sessionId": "s1", "numTurns": 0 }))), None, None), declined("no-turns"));
    let legacy = failed(json!({ "sessionId": "s1", "output": r#"{"num_turns": 0, "x": 1}"# }));
    assert_eq!(choose(Some(legacy), None, None), declined("no-turns"));
}

#[test]
fn a_reset_covers_dependents_and_children_until_a_new_session_is_minted() {
    let dir = swarm_temp_dir("sess-reset").unwrap();
    let claim = claim_engine(&dir, 15_000, "run").unwrap();
    let ids = ["a", "b", "a[0]", "a~x[2]", "c", "ab"];
    let mint = |id: &str, sid: &str| {
        append_run_log(&dir, &json!({ "id": id, "event": "session", "sessionId": sid, "provider": "claude" })).unwrap();
    };
    let resumed_ids = || -> Vec<&str> {
        let pick = |id: &&str| choose_resume(&dir, &json!({ "id": *id, "provider": "claude" })).session_id.is_some();
        ids.iter().copied().filter(pick).collect()
    };
    for id in ids {
        mint(id, "old");
    }
    let tasks = [json!({ "id": "a" }), json!({ "id": "b", "after": ["a"] }), json!({ "id": "c" }), json!({ "id": "ab" })];
    reset_sessions(&dir, &tasks, false, &[]).unwrap();
    assert_eq!(resumed_ids(), ids, "a plain re-run resets nothing");
    reset_sessions(&dir, &tasks, false, &["a".to_string()]).unwrap();
    assert_eq!(resumed_ids(), ["c", "ab"]);
    mint("a", "new");
    assert_eq!(choose_resume(&dir, &json!({ "id": "a", "provider": "claude" })), resumed("new"));
    reset_sessions(&dir, &tasks, true, &[]).unwrap();
    assert!(resumed_ids().is_empty());
    release_engine(&claim);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn in_run_retry_carries_the_session_and_a_provider_switch_drops_it() {
    let last = |turns| TaskRunResult {
        provider: Some("claude".into()),
        session_id: Some("s1".into()),
        num_turns: turns,
        ..TaskRunResult::default()
    };
    let mut task = json!({ "id": "impl", "provider": "claude" });
    carry_session(&mut task, &last(Some(0)));
    assert!(task.get("resume").is_none());
    carry_session(&mut task, &last(Some(3)));
    assert_eq!(task["resume"], "s1");
    task["provider"] = json!("codex");
    carry_session(&mut task, &last(Some(3)));
    assert!(task.get("resume").is_none());
}

#[test]
fn stream_rows_are_throttled_per_kind_but_sessions_never_are() {
    let mut log = StreamLog::new("impl", "claude", "claude");
    let activity = || RunnerEvent::Activity { session_id: None, label: "Read a.rs".into() };
    let usage = || RunnerEvent::Usage { session_id: None, usage: Tokens::default() };
    let session = || RunnerEvent::Session { session_id: "s1".into() };

    let row = log.row(activity(), 10_000).unwrap();
    assert_eq!((&row["id"], &row["event"], &row["activity"]), (&json!("impl"), &json!("activity"), &json!("Read a.rs")));
    assert_eq!(log.row(usage(), 10_001).unwrap()["event"], "tokens");
    assert!(log.row(activity(), 11_999).is_none());
    assert!(log.row(activity(), 12_000).is_some());
    assert_eq!(log.row(session(), 12_001).unwrap()["sessionId"], "s1");
    assert!(log.row(session(), 12_002).is_some());
    assert_eq!(log.row(RunnerEvent::Text { session_id: None, text: "x".into() }, 99_000).unwrap()["event"], "activity");
}
