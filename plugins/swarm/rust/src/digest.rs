use serde_json::{Value, json};
use std::path::{Path, PathBuf};

use crate::config::DEFAULT_TIMEOUT_MS;
use crate::leaf_ids::DIGEST_ID;
use crate::results::store::result_path;

pub fn report_path(results_dir: &Path) -> PathBuf {
    results_dir.join("report.md")
}

pub fn scratch_path(results_dir: &Path) -> PathBuf {
    results_dir.join("scratch-__digest")
}

fn digest_prompt(plan: &Value) -> String {
    let goal = plan
        .get("goal")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("(no goal line provided in the manifest)");
    let results_dir = Path::new(
        plan.get("resultsDir")
            .and_then(Value::as_str)
            .unwrap_or("."),
    );
    let tasks = plan
        .get("tasks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let path_lines: Vec<String> = tasks
        .iter()
        .filter_map(|t| {
            let id = t.get("id")?.as_str()?;
            Some(format!("- {id}: {}", result_path(results_dir, id).display()))
        })
        .collect();
    let report = plan
        .get("digest")
        .and_then(|d| d.get("report"))
        .is_some_and(|v| v.as_bool() == Some(true) || v.as_str().is_some_and(|s| !s.is_empty()));
    let mut prompt = format!(
        "You are the digest stage of a swarm run. Goal: {goal}\nResult files:\n{}\n",
        path_lines.join("\n")
    );
    if report {
        prompt.push_str(&format!(
            "PHASE 1 — write report to {} (scratch {}).\n",
            report_path(results_dir).display(),
            scratch_path(results_dir).display()
        ));
    }
    if let Some(inst) = plan
        .get("digest")
        .and_then(|d| d.get("instructions"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        prompt.push_str("\n\nAdditional instructions from the manifest:\n");
        prompt.push_str(inst);
    }
    prompt
}

/// Port of `buildDigestTask` (`src/digest.mjs:129-156`) for preview validation & argv measurement.
pub fn build_digest_task(plan: &Value) -> Value {
    let tasks = plan
        .get("tasks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let timeout_ms = tasks
        .iter()
        .filter_map(|t| t.get("timeoutMs").and_then(Value::as_u64))
        .max()
        .unwrap_or(DEFAULT_TIMEOUT_MS);
    let digest = plan.get("digest").cloned().unwrap_or(Value::Null);
    let report = digest
        .get("report")
        .is_some_and(|v| v.as_bool() == Some(true) || v.as_str().is_some_and(|s| !s.is_empty()));
    let results_dir = Path::new(
        plan.get("resultsDir")
            .and_then(Value::as_str)
            .unwrap_or("."),
    );
    let cwd = if report {
        scratch_path(results_dir).to_string_lossy().into_owned()
    } else {
        plan.get("cwd")
            .and_then(Value::as_str)
            .unwrap_or(".")
            .to_string()
    };
    let after: Vec<Value> = tasks
        .iter()
        .filter_map(|t| t.get("id").cloned())
        .collect();
    let mut task = json!({
        "id": DIGEST_ID,
        "prompt": digest_prompt(plan),
        "model": digest.get("model").cloned().unwrap_or(Value::Null),
        "provider": digest.get("provider").cloned().unwrap_or(Value::Null),
        "allowedTools": if report { "Read,Write" } else { "Read" },
        "cwd": cwd,
        "originalCwd": plan.get("cwd").cloned().unwrap_or(Value::Null),
        "timeoutMs": timeout_ms,
        "after": after,
        "isDigest": true,
    });
    if report {
        task["writeRoots"] = json!([
            { "path": scratch_path(results_dir).to_string_lossy(), "kind": "directory" },
            { "path": report_path(results_dir).to_string_lossy(), "kind": "file" }
        ]);
    }
    if let Some(m) = plan.get("mcpOff").filter(|v| v.as_array().is_some_and(|a| !a.is_empty())) {
        task["mcpOff"] = m.clone();
    }
    if let Some(p) = plan.get("pluginsOff").filter(|v| v.as_array().is_some_and(|a| !a.is_empty())) {
        task["pluginsOff"] = p.clone();
    }
    task
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn build_digest_task_readonly_uses_read_tool_and_no_write_roots() {
        let plan = json!({
            "resultsDir": "/tmp/run-1",
            "cwd": "/repo",
            "digest": { "provider": "claude", "model": "opus", "instructions": "sum up" },
            "tasks": [
                { "id": "a", "timeoutMs": 60_000 },
                { "id": "b", "timeoutMs": 120_000 }
            ]
        });
        let dt = build_digest_task(&plan);
        assert_eq!(dt["id"], json!("__digest"));
        assert_eq!(dt["allowedTools"], json!("Read"));
        assert!(dt.get("writeRoots").is_none());
        assert_eq!(dt["timeoutMs"], json!(120_000));
    }

    #[test]
    fn build_digest_task_report_mode_uses_read_write_and_typed_write_roots() {
        let plan = json!({
            "resultsDir": "/tmp/run-2",
            "cwd": "/repo",
            "digest": { "provider": "codex", "model": "gpt-6.2-sol", "report": true },
            "tasks": [{ "id": "a", "timeoutMs": 60_000 }]
        });
        let dt = build_digest_task(&plan);
        assert_eq!(dt["allowedTools"], json!("Read,Write"));
        let roots = dt["writeRoots"].as_array().expect("report mode must attach writeRoots");
        assert!(roots.iter().any(|r| r["kind"] == "directory"));
        assert!(roots.iter().any(|r| r["kind"] == "file"));
    }
}
