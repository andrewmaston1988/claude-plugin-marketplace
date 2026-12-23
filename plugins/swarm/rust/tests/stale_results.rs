//! How the readers of a run dir treat a result whose input was replaced, or that an earlier run left.
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

use swarm::leaf_list::list_leaves_from;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::results::log::append_run_log;
use swarm::results::store::{read_result, write_result};
use swarm::resume_preview::changed_finished;
use swarm::runlog::{read_run, result_outdated};
use swarm::scheduler::closing::seed_initial_states;
use swarm::scheduler::session::choose_resume;
use swarm::task_key::task_key;

fn task(id: &str, prompt: &str, after: &[&str]) -> Value {
    json!({ "id": id, "prompt": prompt, "provider": "claude", "model": "claude-sonnet-5-6", "after": after })
}

fn settled(t: &Value, ok: bool, session: &str) -> Value {
    json!({ "id": t["id"], "ok": ok, "provider": "claude", "model": "claude-sonnet-5-6", "sessionId": session,
            "numTurns": 3, "output": "x", "key": task_key(t) })
}

fn with_run(name: &str, body: impl FnOnce(&Path)) {
    let dir: PathBuf = swarm::temp_dir::swarm_temp_dir(name).unwrap();
    let claim = claim_engine(&dir, 15_000, "run").unwrap();
    body(&dir);
    release_engine(&claim);
    let _ = fs::remove_dir_all(&dir);
}

fn log_session(dir: &Path, id: &str, session: &str) {
    let row = json!({ "id": id, "event": "session", "sessionId": session, "provider": "claude" });
    append_run_log(dir, &row).unwrap();
}

#[test]
fn a_leaf_that_never_reran_can_be_edited_and_is_not_graded_again() {
    with_run("stale-edit", |dir| {
        let (list, last) = (task("list", "list", &[]), task("last", "last", &["list"]));
        write_result(dir, "list", &settled(&list, false, "s1")).unwrap();
        write_result(dir, "last", &settled(&last, true, "s2")).unwrap();
        let edited = [list.clone(), task("last", "last, edited", &["list"])];
        assert_eq!(changed_finished(dir, &edited), ["last"], "a finished leaf still refuses an edit");
        seed_initial_states(&[list, last], dir, false, &[]).unwrap();
        assert!(changed_finished(dir, &edited).is_empty(), "nothing current is lost by this edit");
        let gradeable: Vec<String> = list_leaves_from(dir, true).into_iter().map(|l| l.id).collect();
        assert_eq!(gradeable, ["list"]);
    });
}

#[test]
fn a_failed_leaf_starts_cold_once_its_input_is_replaced() {
    with_run("stale-failed", |dir| {
        let (list, last) = (task("list", "list", &[]), task("last", "last", &["list"]));
        write_result(dir, "list", &settled(&list, false, "s1")).unwrap();
        write_result(dir, "last", &settled(&last, false, "s2")).unwrap();
        assert_eq!(choose_resume(dir, &last).session_id.as_deref(), Some("s2"));
        seed_initial_states(&[list.clone(), last.clone()], dir, false, &[]).unwrap();
        assert_eq!(choose_resume(dir, &last).session_id, None, "that session read the old list");
        assert_eq!(choose_resume(dir, &list).session_id.as_deref(), Some("s1"), "its own retry still resumes");
    });
}

#[test]
fn a_rerun_that_died_is_resumed_over_the_ok_result_it_was_replacing() {
    with_run("stale-miss", |dir| {
        let old = task("one", "one", &[]);
        let edited = task("one", "one, edited", &[]);
        write_result(dir, "one", &settled(&old, true, "old")).unwrap();
        seed_initial_states(std::slice::from_ref(&edited), dir, false, &[]).unwrap();
        assert_eq!(choose_resume(dir, &edited).session_id, None);
        log_session(dir, "one", "new");
        seed_initial_states(std::slice::from_ref(&edited), dir, false, &[]).unwrap();
        assert_eq!(choose_resume(dir, &edited).session_id.as_deref(), Some("new"));
        assert_eq!(read_result(dir, "one").unwrap()["output"], "x", "the old output stays readable");
    });
}

#[test]
fn a_settled_leaf_drops_its_live_note_and_an_unlaunched_one_hides_its_old_result() {
    with_run("stale-note", |dir| {
        let rows = [
            json!({ "event": "run-start", "tasks": [{ "id": "one", "model": "m" }, { "id": "two", "model": "m" }] }),
            json!({ "id": "one", "state": "running" }),
            json!({ "id": "one", "event": "activity", "activity": "Bash ls" }),
            json!({ "id": "one", "state": "ok" }),
            json!({ "id": "two", "state": "running" }),
            json!({ "id": "two", "event": "activity", "activity": "Read a" }),
        ];
        for r in &rows {
            append_run_log(dir, r).unwrap();
        }
        let run = read_run(dir, swarm::clock::now_ms(), 15_000).unwrap();
        assert!(run.tasks.iter().find(|t| t.id == "one").unwrap().activity.is_none());
        assert!(run.tasks.iter().find(|t| t.id == "two").unwrap().activity.is_some());
    });
    for state in ["blocked", "failed:stopped"] {
        assert!(result_outdated(Some(state), true));
        assert!(!result_outdated(Some(state), false), "its own failure is worth reading");
    }
    assert!(!result_outdated(Some("ok"), true));
}
