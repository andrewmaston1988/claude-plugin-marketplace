//! How the readers of a run dir treat a result whose input was replaced, or that an earlier run left.
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use swarm::leaf_list::list_leaves_from;
use swarm::results::lock::{claim_engine, release_engine};
use swarm::results::log::append_run_log;
use swarm::results::store::{read_result, write_result};
use swarm::resume_preview::changed_finished;
use swarm::runlog::{read_run, result_outdated};
use swarm::scheduler::session::choose_resume;
use swarm::scheduler::stale::mark_one;
use swarm::task_key::task_key;
use swarm::task_state::TaskState;

/// Seed and mark, as `run_plan` does once the run is sure to start.
fn seed_initial_states(
    tasks: &[Value],
    dir: &Path,
    force: bool,
    redo: &[String],
) -> Result<(HashMap<String, Value>, HashMap<String, TaskState>), String> {
    let seed = swarm::scheduler::closing::seed_initial_states(tasks, dir, force, redo);
    seed.mark(tasks, dir)?;
    Ok((seed.results, seed.states))
}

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
fn a_leaf_held_for_memory_before_it_ran_shows_its_running_time() {
    with_run("stale-held", |dir| {
        let now = swarm::clock::now_ms();
        let at = |ago: i64| swarm::clock::ms_to_iso(now - ago);
        for r in [
            json!({ "ts": at(60_000), "event": "run-start", "tasks": [{ "id": "one", "model": "m" }] }),
            json!({ "ts": at(50_000), "id": "one", "state": "retrying" }),
            json!({ "ts": at(30_000), "id": "one", "state": "running" }),
            json!({ "ts": at(20_000), "id": "one", "state": "retrying" }),
            json!({ "ts": at(10_000), "id": "one", "state": "running" }),
        ] {
            append_run_log(dir, &r).unwrap();
        }
        let run = read_run(dir, now, 15_000).unwrap();
        assert_eq!(run.tasks[0].started_ms, Some(now - 30_000), "counted from its first launch");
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
    let (ok, failed) = (json!({ "ok": true }), json!({ "ok": false }));
    for state in [TaskState::Blocked, TaskState::FailedStopped] {
        assert!(result_outdated(Some(&state), Some(&ok)));
        assert!(!result_outdated(Some(&state), Some(&failed)), "its own failure is worth reading");
    }
    assert!(!result_outdated(Some(&TaskState::Ok), Some(&ok)));
    for state in [TaskState::Skipped, TaskState::Blocked] {
        assert!(result_outdated(
            Some(&state),
            Some(&json!({ "ok": state == TaskState::Skipped, "stale": true }))
        ));
    }
}

#[test]
fn a_session_from_an_attempt_that_died_is_dropped_when_its_input_is_replaced() {
    for stored in [None, Some(false), Some(true)] {
        with_run("stale-died", |dir| {
            let (list, last) = (task("list", "list", &[]), task("last", "last", &["list"]));
            let rerun = || seed_initial_states(&[list.clone(), last.clone()], dir, false, &[]).unwrap();
            let session = || choose_resume(dir, &last).session_id;
            write_result(dir, "list", &settled(&list, false, "s1")).unwrap();
            if let Some(ok) = stored {
                write_result(dir, "last", &settled(&last, ok, "s2")).unwrap();
                rerun();
            }
            log_session(dir, "last", "died");
            assert_eq!(session().as_deref(), Some("died"));
            rerun();
            assert_eq!(session(), None, "stored result: {stored:?}");
        });
    }
}

#[test]
fn a_session_is_reset_even_when_its_result_cannot_be_marked() {
    with_run("stale-crash", |dir| {
        let last = task("last", "last", &[]);
        log_session(dir, "last", "s2");
        assert_eq!(choose_resume(dir, &last).session_id.as_deref(), Some("s2"));
        // A file where the results folder belongs makes the mark fail, as a crash there would.
        fs::write(dir.join("results"), "").unwrap();
        assert!(mark_one(dir, "last", &mut settled(&last, true, "s2")).is_err());
        assert_eq!(choose_resume(dir, &last).session_id, None);
    });
}

#[test]
fn a_finished_leaf_below_a_still_skipped_step_is_reused() {
    with_run("stale-when-skipped", |dir| {
        let list = task("list", "list", &[]);
        let mut extra = task("extra", "extra", &["list"]);
        extra["when"] = json!({ "from": "list", "expr": "false" });
        let last = task("last", "last", &["extra"]);
        write_result(dir, "list", &settled(&list, true, "s1")).unwrap();
        write_result(dir, "last", &settled(&last, true, "s2")).unwrap();

        let (results, states) =
            seed_initial_states(&[list, extra, last.clone()], dir, false, &[]).unwrap();

        assert_eq!(states["extra"], TaskState::Skipped);
        assert_eq!(results["extra"]["output"], "", "a skipped step reads as nothing");
        assert_eq!(states["last"], TaskState::Ok, "a finished leaf below a skipped step is reused");
        assert!(read_result(dir, "last").unwrap().get("stale").is_none());
        assert_eq!(choose_resume(dir, &last).session_id, None, "nothing below it changed");
    });
}

#[test]
fn a_when_that_turns_true_reruns_what_is_below_it() {
    with_run("stale-when-true", |dir| {
        let list = task("list", "list", &[]);
        let mut extra = task("extra", "extra", &["list"]);
        extra["when"] = json!({ "from": "list", "expr": "value == true" });
        let last = task("last", "last", &["extra"]);
        let done = task("done", "done", &["extra"]);
        let mut list_row = settled(&list, true, "s1");
        list_row["outputJson"] = json!(false);
        write_result(dir, "list", &list_row).unwrap();
        log_session(dir, "last", "died");
        write_result(dir, "done", &settled(&done, true, "s2")).unwrap();
        let tasks = [list, extra, last.clone(), done.clone()];

        let (_, states) = seed_initial_states(&tasks, dir, false, &[]).unwrap();
        assert_eq!(states["extra"], TaskState::Skipped);
        assert_eq!(choose_resume(dir, &last).session_id.as_deref(), Some("died"));

        // Its input is still reused, but the value it reads has changed since the last run.
        list_row["outputJson"] = json!(true);
        write_result(dir, "list", &list_row).unwrap();
        let (_, states) = seed_initial_states(&tasks, dir, false, &[]).unwrap();

        assert_eq!(states["extra"], TaskState::Pending, "the step now runs");
        assert_eq!(states["last"], TaskState::Pending);
        assert_eq!(
            choose_resume(dir, &last).session_id.as_deref(),
            Some("died"),
            "an interrupted leaf below keeps its session"
        );
        assert!(
            read_result(dir, "done").unwrap().get("stale").is_some(),
            "a finished leaf below starts cold"
        );
        assert_eq!(choose_resume(dir, &done).session_id, None);
    });
}

#[test]
fn an_interrupted_leaf_below_a_skipped_step_still_resumes() {
    with_run("stale-when", |dir| {
        let list = task("list", "list", &[]);
        let mut extra = task("extra", "extra", &["list"]);
        extra["when"] = json!({ "from": "list", "expr": "false" });
        let last = task("last", "last", &["extra"]);
        let tasks = [list.clone(), extra, last.clone()];
        write_result(dir, "list", &settled(&list, true, "s1")).unwrap();
        log_session(dir, "last", "died");
        seed_initial_states(&tasks, dir, false, &[]).unwrap();
        assert_eq!(choose_resume(dir, &last).session_id.as_deref(), Some("died"), "its input did not change");

        let failed = json!({ "id": "extra", "ok": false, "errorCode": "when", "output": "when eval error" });
        write_result(dir, "extra", &failed).unwrap();
        seed_initial_states(&tasks, dir, false, &[]).unwrap();
        assert_eq!(choose_resume(dir, &last).session_id.as_deref(), Some("died"), "a broken `when` fed it nothing");

        write_result(dir, "last", &settled(&last, true, "died")).unwrap();
        seed_initial_states(&tasks, dir, false, &[]).unwrap();
        log_session(dir, "last", "again");
        seed_initial_states(&tasks, dir, false, &[]).unwrap();
        assert_eq!(
            choose_resume(dir, &last).session_id, None,
            "a finished leaf below a still-skipped step is reused, not re-run"
        );

        write_result(dir, "list", &settled(&list, false, "s1")).unwrap();
        seed_initial_states(&tasks, dir, false, &[]).unwrap();
        assert_eq!(choose_resume(dir, &last).session_id, None, "the list above the skipped step is new");
    });
}
