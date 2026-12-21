use serde_json::Value;
use std::path::Path;

use crate::invocation::codex_sandbox;
use crate::manifest::task_policy::has_write_tools;
use crate::providers::provider_config;
use crate::roots::is_under_root;

fn writable_dirs(task: &Value, cfg: &Value) -> Vec<String> {
    let mut dirs = Vec::new();
    if let Some(cwd) = task.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        dirs.push(cwd.to_string());
    }
    let add_dirs = task
        .get("additionalDirs")
        .or_else(|| provider_config(cfg, "codex").get("additionalDirs"));
    if let Some(v) = add_dirs {
        match v {
            Value::Array(arr) => {
                for d in arr.iter().filter_map(Value::as_str).filter(|s| !s.trim().is_empty()) {
                    dirs.push(d.to_string());
                }
            }
            Value::String(s) if !s.trim().is_empty() => dirs.push(s.clone()),
            _ => {}
        }
    }
    if let Some(wr) = task.get("writeRoots").and_then(Value::as_array) {
        for target in wr {
            let Some(p) = target
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if target.get("kind").and_then(Value::as_str) == Some("file") {
                if let Some(parent) = Path::new(p).parent() {
                    dirs.push(parent.to_string_lossy().into_owned());
                }
            } else {
                dirs.push(p.to_string());
            }
        }
    }
    if let Some(out) = task.get("outputDir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        if task.get("isDigest").and_then(Value::as_bool) != Some(true)
            && has_write_tools(task.get("allowedTools").and_then(Value::as_str))
        {
            dirs.push(out.to_string());
        }
    }
    dirs
}

/// Port of `codexWriteLines` (`src/codex-write-preview.mjs:52-72`).
pub fn codex_write_lines(tasks: &[Value], cfg: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    let mut visit = |task: &Value| {
        if task.get("provider").and_then(Value::as_str) != Some("codex") {
            return;
        }
        let Some(out_dir) = task
            .get("outputDir")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        else {
            return;
        };
        let id = task.get("id").and_then(Value::as_str).unwrap_or("");
        match codex_sandbox(task, cfg).ok().as_deref() {
            Some("read-only") => {
                lines.push(format!(
                    "codex write: {id} must write {out_dir}, but its sandbox is read-only — it needs workspace-write, which a leaf with write tools gets"
                ));
            }
            Some(_) => {
                if !writable_dirs(task, cfg)
                    .iter()
                    .any(|root| is_under_root(out_dir, root))
                {
                    lines.push(format!(
                        "codex write: {id} must write {out_dir}, outside its writable roots — ask the operator, and offer to add it to the task's writeRoots"
                    ));
                }
            }
            None => {
                lines.push(format!(
                    "codex write: {id} must write {out_dir}, outside its writable roots — ask the operator, and offer to add it to the task's writeRoots"
                ));
            }
        }
    };
    for task in tasks {
        visit(task);
        if let Some(children) = task
            .get("childPlan")
            .and_then(|c| c.get("tasks"))
            .and_then(Value::as_array)
        {
            for child in children {
                visit(child);
            }
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn codex_write_preview_lines_cover_readonly_outside_cwd_and_writer() {
        let tmp = swarm_temp_dir("codex-prev-").unwrap();
        let outside = swarm_temp_dir("codex-out-").unwrap();
        let tasks = vec![
            json!({
                "id": "ro_out",
                "provider": "codex",
                "runner": "codex",
                "allowedTools": "Read",
                "cwd": tmp.to_string_lossy(),
                "outputDir": outside.to_string_lossy()
            }),
            json!({
                "id": "writer_out",
                "provider": "codex",
                "runner": "codex",
                "allowedTools": "Read,Write",
                "worktreeName": "writer_out",
                "cwd": tmp.to_string_lossy(),
                "outputDir": outside.to_string_lossy()
            }),
        ];
        let lines = codex_write_lines(&tasks, &json!({}));
        assert!(lines.iter().any(|l| l.contains("ro_out")), "got: {lines:?}");
        assert!(!lines.iter().any(|l| l.contains("writer_out")));
        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn codex_write_preview_flags_readonly_inside_cwd_output_dir() {
        let tmp = swarm_temp_dir("codex-prev-in-").unwrap();
        let sub = tmp.join("sub");
        let tasks = vec![json!({
            "id": "ro_in",
            "provider": "codex",
            "runner": "codex",
            "allowedTools": "Read",
            "cwd": tmp.to_string_lossy(),
            "outputDir": sub.to_string_lossy()
        })];
        let lines = codex_write_lines(&tasks, &json!({}));
        assert!(lines.iter().any(|l| l.contains("ro_in")), "got: {lines:?}");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_write_preview_flags_unusable_sandbox_word() {
        let tmp = swarm_temp_dir("codex-prev-sb-").unwrap();
        let tasks = vec![json!({
            "id": "bad_sb",
            "provider": "codex",
            "runner": "codex",
            "allowedTools": "Read,Write",
            "sandbox": "danger-full-access",
            "cwd": tmp.to_string_lossy(),
            "outputDir": tmp.join("out").to_string_lossy()
        })];
        let lines = codex_write_lines(&tasks, &json!({}));
        assert!(lines.iter().any(|l| l.contains("bad_sb")), "got: {lines:?}");
        let _ = fs::remove_dir_all(&tmp);
    }
}
