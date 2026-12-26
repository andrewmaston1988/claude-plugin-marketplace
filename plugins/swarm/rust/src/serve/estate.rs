use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};

use crate::fsx;
use crate::run_cost::{CostDeps, run_cost};
use crate::runlog::{self, ReadRun};
use crate::serve::grouping::project_grouping;
use crate::sha1;
use crate::tokens::work_tokens;

pub type EstateCache = HashMap<PathBuf, (String, Option<ReadRun>)>;

/// Port of `rootLabelOf(dir)` (`src/serve/estate.mjs:25-28`).
pub fn root_label_of(dir: &Path) -> &'static str {
    let grandparent = dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .and_then(|s| s.to_str());
    if grandparent == Some("runs") {
        "runs"
    } else {
        "output"
    }
}

/// Port of `keyOf(dir)` (`src/serve/estate.mjs:33-38`).
pub fn key_of(dir: &Path) -> String {
    let log_path = dir.join("run.log");
    let log_mtime = fsx::mtime_ms(&log_path)
        .map(|m| m.to_string())
        .unwrap_or_else(|| "undefined".to_string());
    let log_size = fs::metadata(&log_path)
        .map(|m| m.len().to_string())
        .unwrap_or_else(|_| "undefined".to_string());
    let summary_mtime = fsx::mtime_ms(&dir.join("summary.json"))
        .map(|m| m.to_string())
        .unwrap_or_else(|| "-".to_string());
    let manifest_mtime = fsx::mtime_ms(&dir.join("manifest.json"))
        .map(|m| m.to_string())
        .unwrap_or_else(|| "-".to_string());
    format!("{log_mtime}:{log_size}:{summary_mtime}:{manifest_mtime}")
}

fn grouping_for(all: &[runlog::ListedRun]) -> crate::serve::grouping::ProjectGrouping {
    let mut raw_projects: Vec<String> = Vec::new();
    let mut seen_proj: HashSet<&str> = HashSet::new();
    for r in all {
        if seen_proj.insert(r.project.as_str()) {
            raw_projects.push(r.project.clone());
        }
    }
    project_grouping(&raw_projects)
}

fn hash_rows(rows: &[Value]) -> String {
    let serialized = serde_json::to_string(rows).unwrap_or_else(|_| "[]".to_string());
    sha1::hex(serialized.as_bytes())
}

/// Port of `buildSnapshot(home, cache, opts)` (`src/serve/estate.mjs:42-81`).
pub fn build_snapshot(
    home: &Path,
    cache: &mut EstateCache,
    now: i64,
    heartbeat_ms: i64,
    quiet_warn_ms: i64,
    deps: &CostDeps,
) -> (Vec<Value>, String) {
    let all = runlog::list_runs(home, now, heartbeat_ms);
    let grouping = grouping_for(&all);
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    let mut rows: Vec<Value> = Vec::with_capacity(all.len());

    for r in &all {
        seen_dirs.insert(r.dir.clone());
        let key = key_of(&r.dir);
        let needs_read = match cache.get(&r.dir) {
            Some((k, _)) if k == &key => false,
            _ => true,
        };
        if needs_read {
            let run = runlog::read_run_with_quiet(&r.dir, now, quiet_warn_ms, heartbeat_ms);
            cache.insert(r.dir.clone(), (key, run));
        }
        let run = cache.get(&r.dir).and_then(|(_, r)| r.as_ref());
        let group = grouping.group_of(&r.project);
        let group_label = grouping.label_of(&group);
        let run_json = run.map(ReadRun::to_json);
        rows.push(project_row_from_json(r, run_json.as_ref(), &group, &group_label, deps));
    }

    cache.retain(|dir, _| seen_dirs.contains(dir));
    let version = hash_rows(&rows);
    (rows, version)
}

/// Test-bridge variant of `build_snapshot` that accepts a serialized `{ dir: { key, row } }`
/// cache map and returns `(rows, version, next_cache, read_dirs)` so dashboard callers
/// preserve cross-call cache hits and can observe which dirs were actually re-read.
pub fn build_snapshot_with_cache(
    home: &Path,
    cached: Option<&Map<String, Value>>,
    injected_list: Option<&[Value]>,
    injected_runs: Option<&Map<String, Value>>,
    now: i64,
    heartbeat_ms: i64,
    quiet_warn_ms: i64,
    deps: &CostDeps,
) -> (Vec<Value>, String, Map<String, Value>, Vec<String>) {
    let all: Vec<runlog::ListedRun> = match injected_list {
        Some(arr) => arr
            .iter()
            .map(|v| runlog::ListedRun {
                dir: PathBuf::from(v.get("dir").and_then(Value::as_str).unwrap_or("")),
                project: v.get("project").and_then(Value::as_str).unwrap_or("").to_string(),
                name: v.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                mtime_ms: v.get("mtimeMs").and_then(Value::as_i64).unwrap_or(0),
                started_ms: v.get("startedMs").and_then(Value::as_i64),
                active: v.get("active").and_then(Value::as_bool).unwrap_or(false),
                aborted_ms: v.get("abortedMs").and_then(Value::as_i64),
                stopped_ms: v.get("stoppedMs").and_then(Value::as_i64),
            })
            .collect(),
        None => runlog::list_runs(home, now, heartbeat_ms),
    };
    let grouping = grouping_for(&all);
    let mut rows: Vec<Value> = Vec::with_capacity(all.len());
    let mut next_cache: Map<String, Value> = Map::new();
    let mut read_dirs: Vec<String> = Vec::new();

    for r in &all {
        let dir_str = r.dir.to_string_lossy().into_owned();
        let key = key_of(&r.dir);
        let group = grouping.group_of(&r.project);
        let group_label = grouping.label_of(&group);
        let hit_row = cached
            .and_then(|m| m.get(&dir_str))
            .filter(|e| e.get("key").and_then(Value::as_str) == Some(key.as_str()))
            .and_then(|e| e.get("row"))
            .cloned();
        let row = if let Some(mut cached_row) = hit_row {
            if let Some(obj) = cached_row.as_object_mut() {
                obj.insert("active".into(), json!(r.active));
                obj.insert("aborted".into(), json!(r.aborted_ms.is_some()));
                obj.insert("abortedMs".into(), json!(r.aborted_ms));
                obj.insert("stopped".into(), json!(r.stopped_ms.is_some()));
                obj.insert("stoppedMs".into(), json!(r.stopped_ms));
                obj.insert("mtimeMs".into(), json!(r.mtime_ms));
                obj.insert("group".into(), json!(group));
                obj.insert("groupLabel".into(), json!(group_label));
            }
            cached_row
        } else {
            read_dirs.push(dir_str.clone());
            if let Some(inj_val) = injected_runs.and_then(|m| m.get(&dir_str)) {
                project_row_from_json(r, (!inj_val.is_null()).then_some(inj_val), &group, &group_label, deps)
            } else {
                let run_json = runlog::read_run_with_quiet(&r.dir, now, quiet_warn_ms, heartbeat_ms)
                    .map(|run| run.to_json());
                project_row_from_json(r, run_json.as_ref(), &group, &group_label, deps)
            }
        };
        next_cache.insert(dir_str, json!({ "key": key, "row": row }));
        rows.push(row);
    }

    let version = hash_rows(&rows);
    (rows, version, next_cache, read_dirs)
}

fn project_row_from_json(
    r: &runlog::ListedRun,
    run: Option<&Value>,
    group: &str,
    group_label: &str,
    deps: &CostDeps,
) -> Value {
    let tasks = run
        .and_then(|x| x.get("tasks"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let mut provider_tokens: Map<String, Value> = Map::new();
    let mut providers: Vec<String> = Vec::new();
    let mut providers_seen: HashSet<String> = HashSet::new();
    let mut providers_running: Vec<String> = Vec::new();
    let mut running_seen: HashSet<String> = HashSet::new();
    let mut total_tokens: u64 = 0;

    for task in tasks {
        let tok = task.get("tokens").and_then(crate::tokens::Tokens::from_value);
        let wt = work_tokens(tok);
        total_tokens += wt;
        let p_opt = task.get("provider").and_then(Value::as_str).filter(|s| !s.is_empty());
        let p_key = p_opt.unwrap_or("unknown").to_string();
        let cur = provider_tokens.get(&p_key).and_then(Value::as_u64).unwrap_or(0);
        provider_tokens.insert(p_key.clone(), Value::from(cur + wt));
        if task
            .get("state")
            .and_then(Value::as_str)
            .map(crate::task_state::TaskState::parse)
            == Some(crate::task_state::TaskState::Running)
            && running_seen.insert(p_key.clone())
        {
            providers_running.push(p_key);
        }
        if let Some(p) = p_opt {
            if providers_seen.insert(p.to_string()) {
                providers.push(p.to_string());
            }
        }
    }

    let cost = run_cost(tasks, deps);
    let has_cost = cost.usd.is_some() || cost.week_pct.is_some();
    let mut obj = Map::new();
    obj.insert("project".into(), json!(r.project));
    obj.insert("name".into(), json!(r.name));
    obj.insert("rootLabel".into(), json!(root_label_of(&r.dir)));
    obj.insert("active".into(), json!(r.active));
    obj.insert("aborted".into(), json!(r.aborted_ms.is_some()));
    obj.insert("abortedMs".into(), json!(r.aborted_ms));
    obj.insert("stopped".into(), json!(r.stopped_ms.is_some()));
    obj.insert("stoppedMs".into(), json!(r.stopped_ms));
    obj.insert("mtimeMs".into(), json!(r.mtime_ms));
    obj.insert("group".into(), json!(group));
    obj.insert("groupLabel".into(), json!(group_label));
    obj.insert("startedMs".into(), run.and_then(|x| x.get("startedMs")).cloned().unwrap_or(Value::Null));
    obj.insert("finishedMs".into(), run.and_then(|x| x.get("finishedMs")).cloned().unwrap_or(Value::Null));
    obj.insert("byState".into(), run.and_then(|x| x.get("totals")).and_then(|t| t.get("byState")).cloned().unwrap_or_else(|| json!({})));
    obj.insert("leaves".into(), json!(tasks.len()));
    obj.insert("waves".into(), json!(run.and_then(|x| x.get("waves")).and_then(Value::as_array).map(Vec::len).unwrap_or(0)));
    obj.insert("tokens".into(), json!(total_tokens));
    obj.insert("providers".into(), json!(providers));
    obj.insert("providerTokens".into(), Value::Object(provider_tokens));
    obj.insert("providersRunning".into(), json!(providers_running));
    obj.insert("hasDigest".into(), json!(has_any(run, &["digestPath"])));
    obj.insert("hasReport".into(), json!(has_any(run, &["reportPath", "reportHtmlPath"])));
    if has_cost {
        if let Ok(cv) = serde_json::to_value(&cost) {
            obj.insert("cost".into(), cv);
        }
    }
    Value::Object(obj)
}

fn has_any(run: Option<&Value>, paths: &[&str]) -> bool {
    run.is_some_and(|run| paths.iter().any(|key| run.get(key).is_some_and(|path| !path.is_null())))
}

/// Port of `filterRuns(rows, { finishedPerProject, expanded })` (`src/serve/estate.mjs:85-97`).
pub fn filter_runs(
    rows: &[Value],
    finished_per_project: usize,
    expanded: &HashSet<String>,
) -> (Vec<Value>, Map<String, Value>) {
    let mut totals: HashMap<String, usize> = HashMap::new();
    for r in rows {
        if !r.get("active").and_then(Value::as_bool).unwrap_or(false) {
            let group = r
                .get("group")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            *totals.entry(group).or_insert(0) += 1;
        }
    }
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut picked = Vec::new();
    for r in rows {
        if r.get("active").and_then(Value::as_bool).unwrap_or(false) {
            picked.push(r.clone());
            continue;
        }
        let group = r
            .get("group")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if expanded.contains(&group) {
            picked.push(r.clone());
            continue;
        }
        let n = seen.entry(group).or_insert(0);
        if *n < finished_per_project {
            picked.push(r.clone());
        }
        *n += 1;
    }
    let mut finished_totals = Map::new();
    for (k, v) in totals {
        finished_totals.insert(k, Value::from(v as u64));
    }
    (picked, finished_totals)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_runs_caps_finished_per_group_and_respects_expanded() {
        let rows = vec![
            json!({"name": "a1", "group": "g1", "active": true}),
            json!({"name": "f1", "group": "g1", "active": false}),
            json!({"name": "f2", "group": "g1", "active": false}),
            json!({"name": "f3", "group": "g2", "active": false}),
            json!({"name": "f4", "group": "g2", "active": false}),
        ];
        let mut exp = HashSet::new();
        exp.insert("g2".to_string());
        let (picked, totals) = filter_runs(&rows, 1, &exp);
        assert_eq!(picked.len(), 4);
        assert_eq!(totals.get("g1"), Some(&json!(2)));
        assert_eq!(totals.get("g2"), Some(&json!(2)));
    }

    const NOW: i64 = 1_797_508_800_000; // 2026-12-17T12:00:00Z

    fn run_dir(home: &Path, name: &str) -> PathBuf {
        let dir = home.join("output").join("proj").join(name);
        fs::create_dir_all(&dir).unwrap();
        let start = json!({"ts": "2026-12-17T11:00:00.000Z", "event": "run-start", "tasks": [{"id": "a", "model": "m"}]});
        fs::write(dir.join("run.log"), format!("{start}\n")).unwrap();
        dir
    }

    fn scan(home: &Path, cache: &mut EstateCache, now: i64) -> Value {
        build_snapshot(home, cache, now, 15_000, 60_000, &CostDeps::default()).0.remove(0)
    }

    #[test]
    fn says_which_document_a_run_has() {
        let home = crate::temp_dir::swarm_temp_dir("estate-docs-").unwrap();
        for (name, file, digest, report) in
            [("a-1", None, false, false), ("b-1", Some("digest.md"), true, false), ("c-1", Some("report.md"), false, true), ("d-1", Some("report.html"), false, true)]
        {
            let dir = run_dir(&home, name);
            if let Some(file) = file {
                fs::write(dir.join(file), "x").unwrap();
            }
            let row = scan(&home, &mut EstateCache::new(), NOW + 5_000);
            assert_eq!((&row["hasDigest"], &row["hasReport"]), (&json!(digest), &json!(report)), "{name}");
            fs::remove_dir_all(dir).unwrap();
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sends_when_a_run_was_stopped() {
        let home = crate::temp_dir::swarm_temp_dir("estate-stop-").unwrap();
        let dir = run_dir(&home, "r-1");
        fs::write(dir.join("summary.json"), json!({"finished": "2026-12-17T12:00:00.000Z", "stopped": true}).to_string()).unwrap();
        let row = scan(&home, &mut EstateCache::new(), NOW + 5_000);
        assert_eq!((&row["stoppedMs"], &row["abortedMs"], &row["stopped"], &row["aborted"]), (&json!(NOW), &Value::Null, &json!(true), &json!(false)));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sends_the_end_of_a_run_that_died_after_it_was_last_read() {
        let home = crate::temp_dir::swarm_temp_dir("estate-died-").unwrap();
        let dir = run_dir(&home, "r-1");
        fs::write(dir.join("heartbeat"), "1").unwrap();
        let beat = fsx::mtime_ms(&dir.join("heartbeat")).unwrap();
        let mut cache = EstateCache::new();
        let alive = scan(&home, &mut cache, beat + 1_000);
        assert_eq!((&alive["active"], &alive["abortedMs"]), (&json!(true), &Value::Null));
        // Nothing is written: only the heartbeat has grown old.
        let died = scan(&home, &mut cache, beat + 600_000);
        assert_eq!(died["aborted"], json!(true));
        assert!(died["abortedMs"].as_i64().is_some_and(|ms| (ms - beat).abs() < 5_000), "{died}");
        let _ = fs::remove_dir_all(&home);
    }
}
