pub mod context_fit;
pub mod dispatch_budget;
pub mod leaf_guard;
pub mod loader;
pub mod model_gates;
pub mod must_read;
pub mod normalize;
pub mod relations;
pub mod role;
pub mod task_policy;
pub mod task_shape;
pub mod top;
pub mod worktree_groups;

use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::config::runs_key_for;
use crate::json::to_string_js;
use crate::paths::resolve_from;
use crate::runlog::read_roots;
use crate::sha1::hex as sha1_hex;
use crate::stale_lock::unstarted_run_skeleton;

pub const CONFLICT_REMEDY: &str = "inspect each run (swarm status <dir>, swarm list), preserve both histories, pass the intended directory explicitly (an explicit resultsDir in the manifest, or name the run's directory on the command line), and reconcile the duplicate before retrying";

#[derive(Debug, Clone)]
pub struct ValidationError {
    pub errors: Vec<String>,
}

impl std::fmt::Display for ValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "manifest invalid:\n  - {}",
            self.errors.join("\n  - ")
        )
    }
}

impl std::error::Error for ValidationError {}

fn render_arg(v: &Value) -> String {
    match v.as_str() {
        Some(s) => s.to_string(),
        None => to_string_js(v),
    }
}

/// Port of `applyArgsToRawTasks` (`src/manifest.mjs:56-69`).
pub fn apply_args_to_raw_tasks(
    raw_tasks: &mut [Value],
    args: Option<&Map<String, Value>>,
    used: &mut HashSet<String>,
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
) {
    let supplied = match args {
        Some(map) if !map.is_empty() => map.keys().cloned().collect::<Vec<_>>().join(", "),
        _ => "(none)".to_string(),
    };
    for t in raw_tasks.iter_mut() {
        let Some(prompt) = t.get("prompt").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        let mut out = String::with_capacity(prompt.len());
        let mut rest = prompt.as_str();
        while let Some(start) = rest.find("{{args.") {
            out.push_str(&rest[..start]);
            let after_prefix = &rest[start + 7..];
            if let Some(end) = after_prefix.find("}}") {
                let key = &after_prefix[..end];
                if !key.is_empty()
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                {
                    if let Some(val) = args.and_then(|m| m.get(key)) {
                        used.insert(key.to_string());
                        out.push_str(&render_arg(val));
                    } else {
                        errors.push(format!(
                            "{}: {{{{args.{key}}}}} has no supplied value — supplied keys: {supplied}; pass --args '{{\"{key}\": \"…\"}}'",
                            label(t)
                        ));
                        out.push_str(&rest[start..start + 7 + end + 2]);
                    }
                    rest = &after_prefix[end + 2..];
                    continue;
                }
            }
            out.push_str("{{args.");
            rest = after_prefix;
        }
        out.push_str(rest);
        if let Some(obj) = t.as_object_mut() {
            obj.insert("prompt".to_string(), Value::String(out));
        }
    }
}

/// Port of `argsFingerprint` (`src/manifest.mjs:83-86`).
pub fn args_fingerprint(args: Option<&Map<String, Value>>) -> Option<String> {
    let map = args?;
    if map.is_empty() {
        return None;
    }
    let json = crate::json::to_canonical_json_js(&Value::Object(map.clone()));
    Some(sha1_hex(json.as_bytes())[..8].to_string())
}

/// Port of `readManifestJson` (`src/manifest.mjs:152-156`): fence-tolerant JSON read.
pub fn read_manifest_json(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let trimmed = text.trim();
    let body = if let Some(after_open) = trimmed.strip_prefix("```") {
        if let Some(stripped_close) = after_open.strip_suffix("```") {
            let after_lang = stripped_close
                .strip_prefix("json")
                .unwrap_or(stripped_close);
            after_lang.trim()
        } else {
            &text
        }
    } else {
        &text
    };
    serde_json::from_str(body).map_err(|e| e.to_string())
}

pub fn run_stem(manifest_path: &Path, args_fp: Option<&str>) -> String {
    let base = manifest_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let stem = if base.len() >= 5 && base[base.len() - 5..].eq_ignore_ascii_case(".json") {
        &base[..base.len() - 5]
    } else {
        base
    };
    match args_fp {
        Some(fp) if !fp.is_empty() => format!("{stem}.{fp}"),
        _ => stem.to_string(),
    }
}

fn highest_run_n(base: &Path, stem: &str) -> u64 {
    let Ok(entries) = fs::read_dir(base) else {
        return 0;
    };
    let prefix = format!("{stem}-");
    let mut best = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(s) = name.to_str() else {
            continue;
        };
        if let Some(rest) = s.strip_prefix(&prefix) {
            if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
                if let Ok(n) = rest.parse::<u64>() {
                    best = best.max(n);
                }
            }
        }
    }
    best
}

pub fn latest_run_dir(base: &Path, manifest_path: &Path, args_fp: Option<&str>) -> PathBuf {
    let stem = run_stem(manifest_path, args_fp);
    let n = highest_run_n(base, &stem).max(1);
    base.join(format!("{stem}-{n}"))
}

pub fn latest_run_dir_or_null(
    base: &Path,
    manifest_path: &Path,
    args_fp: Option<&str>,
) -> Option<PathBuf> {
    let stem = run_stem(manifest_path, args_fp);
    let n = highest_run_n(base, &stem);
    (n > 0).then(|| base.join(format!("{stem}-{n}")))
}

fn shell_quote(value: &str) -> String {
    if cfg!(windows) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        let mut out = String::from("\"");
        for ch in value.chars() {
            if matches!(ch, '\\' | '"' | '$' | '`') {
                out.push('\\');
            }
            out.push(ch);
        }
        out.push('"');
        out
    }
}

pub fn conflict_remedy(dirs: &[PathBuf]) -> String {
    let cmds: Vec<String> = dirs
        .iter()
        .map(|d| format!("swarm status {}", shell_quote(&d.to_string_lossy())))
        .collect();
    if cmds.is_empty() {
        CONFLICT_REMEDY.to_string()
    } else {
        CONFLICT_REMEDY.replace("swarm status <dir>", &cmds.join(" and "))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunRootChoice {
    None,
    Dir(PathBuf),
    Conflict(Vec<PathBuf>),
}

fn run_dir_empty(dir: &Path, heartbeat_ms: i64) -> bool {
    match fs::read_dir(dir) {
        Ok(mut rd) => rd.next().is_none() || unstarted_run_skeleton(dir, heartbeat_ms),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Port of `runRootsFor` (`src/worktree.mjs:145-153`).
pub fn run_roots_for(home: &Path, project: &str, name: &str, heartbeat_ms: i64) -> RunRootChoice {
    let candidates = [
        resolve_from(home, &format!("output/{project}/{name}")),
        resolve_from(home, &format!("runs/{project}/{name}")),
    ];
    let held: Vec<PathBuf> = candidates.into_iter().filter(|p| p.exists()).collect();
    match held.len() {
        0 => RunRootChoice::None,
        1 => RunRootChoice::Dir(held.into_iter().next().unwrap()),
        _ => {
            let populated: Vec<PathBuf> = held
                .iter()
                .filter(|d| !run_dir_empty(d, heartbeat_ms))
                .cloned()
                .collect();
            if populated.len() == 2 {
                RunRootChoice::Conflict(populated)
            } else {
                RunRootChoice::Dir(
                    populated
                        .into_iter()
                        .next()
                        .unwrap_or_else(|| held.into_iter().next().unwrap()),
                )
            }
        }
    }
}

/// Port of `defaultResultsDir` (`src/manifest.mjs:92-103`).
pub fn default_results_dir(
    manifest_path: &Path,
    toplevel: &str,
    args_fp: Option<&str>,
    home: &Path,
    heartbeat_ms: i64,
) -> Result<PathBuf, String> {
    let project = runs_key_for(toplevel);
    let stem = run_stem(manifest_path, args_fp);
    let mut highest = 0u64;
    for root in read_roots(home) {
        highest = highest.max(highest_run_n(&root.join(&project), &stem));
    }
    let name = format!("{stem}-{}", highest.max(1));
    match run_roots_for(home, &project, &name, heartbeat_ms) {
        RunRootChoice::Conflict(both) => {
            let a = &both[0];
            let b = &both[1];
            let base = a.file_name().and_then(|s| s.to_str()).unwrap_or(&name);
            Err(format!(
                "run '{base}' holds history under both results roots: '{}' and '{}' — refusing to choose one; {}. Do not rely on \"swarm migrate-home\" alone: it refuses this same state.",
                a.display(),
                b.display(),
                conflict_remedy(&both)
            ))
        }
        RunRootChoice::Dir(d) => Ok(d),
        RunRootChoice::None => Ok(home.join("output").join(project).join(name)),
    }
}

/// Port of `effectivePlanDoc` (`src/manifest.mjs:468-490`).
pub fn effective_plan_doc(plan: &Value) -> Value {
    fn strip_task(t: &Value) -> Value {
        let mut o = Map::new();
        if let Some(id) = t.get("id") {
            o.insert("id".to_string(), id.clone());
        }
        if let Some(model) = t.get("model") {
            o.insert("model".to_string(), model.clone());
        }
        if let Some(prompt) = t.get("prompt").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            o.insert("prompt".to_string(), Value::String(prompt.to_string()));
        }
        if let Some(br) = t.get("branchName") {
            if !br.is_null() {
                o.insert("branch".to_string(), br.clone());
            }
        }
        for k in [
            "provider",
            "fallbackModel",
            "fallbackProvider",
            "effort",
            "allowedTools",
            "after",
            "when",
            "forEach",
            "compute",
            "returns",
            "verifyCitations",
            "workspace",
            "outputDir",
            "mustRead",
            "check",
            "contextWindow",
            "role",
        ] {
            let Some(v) = t.get(k) else {
                continue;
            };
            if v.is_null()
                || v.as_str() == Some("")
                || v.as_array().is_some_and(Vec::is_empty)
            {
                continue;
            }
            o.insert(k.to_string(), v.clone());
        }
        if let Some(children) = t
            .get("childPlan")
            .and_then(|cp| cp.get("tasks"))
            .and_then(Value::as_array)
        {
            o.insert(
                "child".to_string(),
                Value::Array(children.iter().map(strip_task).collect()),
            );
        }
        Value::Object(o)
    }

    let mut doc = Map::new();
    if let Some(goal) = plan.get("goal").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        doc.insert("goal".to_string(), Value::String(goal.to_string()));
    }
    if let Some(r) = plan.get("ref").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        doc.insert("ref".to_string(), Value::String(r.to_string()));
    }
    if let Some(args) = plan.get("args").and_then(Value::as_object) {
        if !args.is_empty() {
            doc.insert("args".to_string(), Value::Object(args.clone()));
            if let Some(fp) = args_fingerprint(Some(args)) {
                doc.insert("argsFingerprint".to_string(), Value::String(fp));
            }
        }
    }
    if let Some(rd) = plan.get("resultsDir") {
        doc.insert("resultsDir".to_string(), rd.clone());
    }
    if let Some(cwd) = plan.get("cwd") {
        doc.insert("cwd".to_string(), cwd.clone());
    }
    let tasks = plan
        .get("tasks")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().map(strip_task).collect())
        .unwrap_or_default();
    doc.insert("tasks".to_string(), Value::Array(tasks));
    if let Some(digest) = plan.get("digest").filter(|v| !v.is_null()) {
        doc.insert("digest".to_string(), digest.clone());
    }
    if let Some(template) = plan.get("template") {
        doc.insert("template".to_string(), template.clone());
    }
    Value::Object(doc)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::resume_preview::{changed_finished, resume_preview};
    use crate::task_key::task_key;
    use crate::validate_summary::contract_summary_lines;
    use serde_json::json;

    #[test]
    fn args_substitution_and_fingerprint() {
        let mut tasks = vec![json!({
            "id": "a",
            "prompt": "Check {{args.base}} against {{args.count}}",
            "model": "sonnet"
        })];
        let mut args = Map::new();
        args.insert("count".into(), json!(3));
        args.insert("base".into(), json!("master"));
        let mut used = HashSet::new();
        let mut errors = Vec::new();
        apply_args_to_raw_tasks(&mut tasks, Some(&args), &mut used, &mut errors, &|t| {
            format!("task '{}'", t["id"].as_str().unwrap_or(""))
        });
        assert!(errors.is_empty());
        assert_eq!(tasks[0]["prompt"], "Check master against 3");
        assert!(used.contains("base") && used.contains("count"));

        // Key-order independent fingerprint
        let mut args2 = Map::new();
        args2.insert("base".into(), json!("master"));
        args2.insert("count".into(), json!(3));
        assert_eq!(args_fingerprint(Some(&args)), args_fingerprint(Some(&args2)));
    }

    #[test]
    fn validators_catch_shape_cycle_role_and_must_read() {
        let label = |t: &Value| format!("task '{}'", t["id"].as_str().unwrap_or("?"));
        let tasks = vec![
            json!({ "id": "a", "prompt": "p", "model": "sonnet", "after": ["b"], "isolation": "worktree" }),
            json!({ "id": "b", "prompt": "p", "model": "sonnet", "after": ["a"], "role": "verifier", "allowedTools": "Read,Edit" }),
        ];
        let mut errors = Vec::new();
        task_shape::validate_task_shapes(&tasks, &mut errors, &label);
        assert!(errors.iter().any(|e| e.contains("isolation was removed")));
        assert!(relations::detect_cycle(&tasks).is_some());
        let rerrs = role::role_errors(&tasks, &label, None);
        assert!(rerrs.iter().any(|e| e.contains("may not hold edit tools")));
    }

    #[test]
    fn resume_preview_and_changed_finished() {
        let dir = std::env::temp_dir().join(format!("swarm-rp-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("results")).unwrap();
        let t1 = json!({ "id": "a", "prompt": "old", "model": "sonnet", "after": [] });
        let t2 = json!({ "id": "b", "prompt": "new", "model": "sonnet", "after": ["a"] });
        let key1 = task_key(&t1);
        fs::write(
            dir.join("results").join("a.json"),
            json!({ "id": "a", "ok": true, "key": key1 }).to_string(),
        )
        .unwrap();
        let t1_changed = json!({ "id": "a", "prompt": "edited", "model": "sonnet", "after": [] });
        let changed = changed_finished(&dir, &[t1_changed.clone(), t2.clone()]);
        assert_eq!(changed, vec!["a"]);
        let lines = resume_preview(&dir, &[t1_changed, t2], 15_000);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains("a (definition changed)"));
        assert!(lines[0].contains("b (new)"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn contract_summary_formats_all_four_lines() {
        let tasks = vec![json!({
            "id": "audit",
            "returns": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "file": { "type": "string" },
                        "line": { "type": "integer" },
                        "quote": { "type": "string" }
                    },
                    "required": ["file", "line", "quote"]
                }
            },
            "mustRead": ["src/a.rs", { "index": "idx.json" }],
            "check": ["node", "check.mjs", "{output}"]
        })];
        let lines = contract_summary_lines(&tasks);
        assert_eq!(lines.len(), 4);
        assert!(lines[0].starts_with("returns validated: audit"));
        assert!(lines[1].starts_with("citations verified mechanically: audit"));
        assert!(lines[2].starts_with("must-read enforced: audit (2 entries, index)"));
        assert!(lines[3].starts_with("output check: audit"));
    }
}
