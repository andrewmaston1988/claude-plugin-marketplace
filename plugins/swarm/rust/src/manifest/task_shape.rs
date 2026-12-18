use serde_json::Value;
use std::collections::HashSet;

use super::task_policy::{has_write_tools, is_agentless};
use crate::json::to_string_js;

const KNOWN_TASK_KEYS: &[&str] = &[
    "id",
    "prompt",
    "model",
    "provider",
    "seatReason",
    "role",
    "fallbackModel",
    "fallbackProvider",
    "effort",
    "allowedTools",
    "cwd",
    "workspace",
    "branch",
    "outputDir",
    "timeoutMs",
    "after",
    "compute",
    "when",
    "forEach",
    "returns",
    "verifyCitations",
    "manifest",
    "integrate",
    "settings",
    "leafGuard",
    "mustRead",
    "check",
    "contextWindow",
];

const MANIFEST_BANNED_KEYS: &[&str] = &[
    "prompt",
    "model",
    "compute",
    "returns",
    "workspace",
    "branch",
    "allowedTools",
    "outputDir",
    "effort",
    "fallbackModel",
    "mustRead",
    "check",
    "contextWindow",
    "role",
];

const LEAF_GUARD_ENV_KEYS: &[(&str, &str)] = &[
    ("SWARM_LEAF", "use \"leafGuard\": false to opt out instead"),
    (
        "SWARM_LEAF_GUARD",
        "use \"leafGuard\": false to opt out instead",
    ),
    (
        "SWARM_LEAF_GUARD_PROJECT",
        "use \"leafGuard\": false to opt out instead",
    ),
    (
        "SWARM_WRITE_GUARD_ROOTS",
        "the roots are the task's own tree plus its outputDir, set by the engine at spawn",
    ),
];

fn is_valid_id(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_clone_id(s: &str) -> bool {
    let Some(stripped) = s.strip_suffix(']') else {
        return false;
    };
    let Some((_, digits)) = stripped.rsplit_once('[') else {
        return false;
    };
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn is_canonical_provider(s: &str) -> bool {
    let mut bytes = s.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_filename_safe(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_branch_safe(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'/' | b'-'))
}

fn is_pos_int(v: &Value) -> bool {
    if let Some(n) = v.as_i64() {
        return n >= 1;
    }
    if let Some(n) = v.as_u64() {
        return n >= 1;
    }
    if let Some(f) = v.as_f64() {
        return f.is_finite() && f.fract() == 0.0 && f >= 1.0;
    }
    false
}

/// Port of `validateTaskShapes` (`src/manifest-task-shape.mjs:46-196`).
pub fn validate_task_shapes(
    raw_tasks: &[Value],
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
) {
    let mut seen: HashSet<String> = HashSet::new();
    for t in raw_tasks {
        let l = label(t);
        if let Some(obj) = t.as_object() {
            for k in obj.keys() {
                if k == "isolation" {
                    continue;
                }
                if !KNOWN_TASK_KEYS.contains(&k.as_str()) {
                    errors.push(format!(
                        "{l}: unknown key '{k}' — known keys: {}",
                        KNOWN_TASK_KEYS.join(", ")
                    ));
                }
            }
        }

        let id_str = t.get("id").and_then(Value::as_str);
        if let Some(id) = id_str {
            if is_clone_id(id) {
                errors.push(format!("{l}: ids ending in [n] are reserved for forEach clones"));
            } else if id.starts_with("__") {
                errors.push(format!(
                    "{l}: ids starting with '__' are reserved for engine-synthesized tasks"
                ));
            } else if !is_valid_id(id) {
                errors.push(format!(
                    "{l}: id is required and must be filename-safe ([A-Za-z0-9._-], not starting with '.'/'-')"
                ));
            } else if !seen.insert(id.to_string()) {
                errors.push(format!("{l}: duplicate id"));
            }
        } else {
            errors.push(format!(
                "{l}: id is required and must be filename-safe ([A-Za-z0-9._-], not starting with '.'/'-')"
            ));
        }

        if let Some(m) = t.get("manifest") {
            if !m.as_str().is_some_and(|s| !s.is_empty()) {
                errors.push(format!(
                    "{l}: manifest must be a path string — e.g. \"manifest\": \"audit-one-repo.json\""
                ));
            }
            for &k in MANIFEST_BANNED_KEYS {
                if t.get(k).is_some() {
                    errors.push(format!(
                        "{l}: the manifest task is an agentless container — {k} belongs on the child's own tasks"
                    ));
                }
            }
        } else if t.get("compute").is_some() {
            let agent_keys: Vec<&str> = [
                "model",
                "prompt",
                "fallbackModel",
                "effort",
                "allowedTools",
                "workspace",
                "branch",
                "outputDir",
                "check",
                "contextWindow",
                "role",
            ]
            .into_iter()
            .filter(|&k| t.get(k).is_some())
            .collect();
            if !agent_keys.is_empty() {
                errors.push(format!(
                    "{l}: compute tasks are agentless — remove {}; the expression runs in the engine, no leaf is spawned",
                    agent_keys.join("/")
                ));
            }
            if t.get("forEach").is_some() {
                errors.push(format!(
                    "{l}: a task cannot be both forEach and compute — compute the list in one step, forEach over it in the next"
                ));
            }
        } else if let Some(spec) = t.get("integrate") {
            let agent_keys: Vec<&str> = [
                "model",
                "prompt",
                "fallbackModel",
                "effort",
                "allowedTools",
                "returns",
                "workspace",
                "branch",
                "outputDir",
                "check",
                "contextWindow",
                "role",
            ]
            .into_iter()
            .filter(|&k| t.get(k).is_some())
            .collect();
            if !agent_keys.is_empty() {
                errors.push(format!(
                    "{l}: integrate tasks are agentless — remove {}; the merge runs in the engine, no leaf is spawned",
                    agent_keys.join("/")
                ));
            }
            let Some(obj) = spec.as_object() else {
                errors.push(format!(
                    "{l}: integrate must be an object — e.g. \"integrate\": {{\"into\": \"feat\", \"from\": [\"migrate-x\", \"migrate-y\"]}}"
                ));
                continue;
            };
            for k in obj.keys() {
                if k != "into" && k != "from" {
                    errors.push(format!(
                        "{l}: unknown key '{k}' in integrate — the shape is {{\"into\": \"<worktree name>\", \"from\": [\"<task id>\", …]}}"
                    ));
                }
            }
            if !obj
                .get("into")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                errors.push(format!(
                    "{l}: integrate.into is required — the worktree name the merged work lands in; e.g. {{\"into\": \"feat\", \"from\": [\"migrate-x\"]}}"
                ));
            }
            if !obj
                .get("from")
                .and_then(Value::as_array)
                .is_some_and(|a| !a.is_empty())
            {
                errors.push(format!(
                    "{l}: integrate.from must be a non-empty array of task ids to merge — e.g. {{\"into\": \"feat\", \"from\": [\"migrate-x\", \"migrate-y\"]}}"
                ));
            }
        } else {
            if !t
                .get("prompt")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                errors.push(format!("{l}: prompt is required"));
            }
            if !t
                .get("model")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
            {
                errors.push(format!("{l}: model is required"));
            }
        }

        if let Some(p) = t.get("provider") {
            if !p.as_str().is_some_and(is_canonical_provider) {
                errors.push(format!(
                    "{l}: provider must be a canonical lowercase identifier (e.g. \"codex\")"
                ));
            }
        }
        if let Some(fp) = t.get("fallbackProvider") {
            if !fp.as_str().is_some_and(is_canonical_provider) {
                errors.push(format!(
                    "{l}: fallbackProvider must be a canonical lowercase identifier (e.g. \"claude\")"
                ));
            }
        }
        if let Some(eff) = t.get("effort") {
            if !eff.as_str().is_some_and(|s| !s.trim().is_empty()) {
                errors.push(format!(
                    "{l}: effort must be a non-empty string — e.g. \"effort\": \"medium\""
                ));
            }
        }
        if let Some(role) = t.get("role") {
            if role.as_str() != Some("verifier") {
                errors.push(format!(
                    "{l}: role must be \"verifier\" — the one role validate enforces, e.g. \"role\": \"verifier\""
                ));
            }
        }
        if t.get("isolation").is_some() {
            errors.push(format!(
                "{l}: isolation was removed — a writer always gets a tree and a reader never does, so there is nothing to declare.\n    Delete it. Only name a workspace if leaves must SHARE one tree:\n        \"workspace\": \"feat\"\n    To read a path in place, just point cwd at it — readers run in the live repo."
            ));
        }
        if let Some(ws) = t.get("workspace") {
            match ws.as_str() {
                None | Some("") => errors.push(format!(
                    "{l}: workspace must be a non-empty string naming the shared tree — e.g. \"workspace\": \"feat\""
                )),
                Some(s) if !is_filename_safe(s) => errors.push(format!(
                    "{l}: workspace '{s}' must be filename-safe (letters, digits, dot, dash, underscore) — it becomes a directory and a branch name"
                )),
                Some(_) => {
                    if !is_agentless(t)
                        && t.get("manifest").is_none()
                        && !has_write_tools(t.get("allowedTools").and_then(Value::as_str))
                    {
                        errors.push(format!(
                            "{l}: workspace is for leaves that WRITE — a read-only leaf owns no tree to share.\n    Drop \"workspace\", or give it write tools — e.g. \"allowedTools\": \"Read,Edit,Bash\""
                        ));
                    }
                }
            }
        }
        if let Some(br) = t.get("branch") {
            match br.as_str() {
                Some(s) if is_branch_safe(s) => {
                    if !is_agentless(t)
                        && t.get("manifest").is_none()
                        && !has_write_tools(t.get("allowedTools").and_then(Value::as_str))
                    {
                        errors.push(format!(
                            "{l}: branch is for leaves that WRITE — a read-only leaf commits nothing, so it owns no branch.\n    Drop \"branch\", or give it write tools — e.g. \"allowedTools\": \"Read,Edit,Bash\""
                        ));
                    }
                }
                _ => errors.push(format!(
                    "{l}: branch must be a git branch name (letters, digits, dot, dash, underscore, slash) — e.g. \"branch\": \"swarm/eco-p3\""
                )),
            }
        }
        if let Some(ms) = t.get("timeoutMs") {
            if !is_pos_int(ms) {
                errors.push(format!("{l}: timeoutMs must be a positive integer"));
            }
        }
        if let Some(cw) = t.get("contextWindow") {
            if cw.as_str() != Some("1m") {
                errors.push(format!(
                    "{l}: contextWindow only accepts \"1m\" — e.g. \"contextWindow\": \"1m\""
                ));
            }
        }
        if let Some(settings) = t.get("settings") {
            if let Some(sobj) = settings.as_object() {
                if let Some(env_obj) = sobj.get("env").and_then(Value::as_object) {
                    for &(key, remedy) in LEAF_GUARD_ENV_KEYS {
                        if env_obj.contains_key(key) {
                            errors.push(format!(
                                "{l}: settings.env may not set '{key}' — it is engine-controlled; {remedy}"
                            ));
                        }
                    }
                }
                if sobj.contains_key("deniedMcpServers") {
                    errors.push(format!(
                        "{l}: settings.deniedMcpServers is engine-controlled — give this leaf a server by naming its tool in allowedTools (e.g. \"mcp__blender\"), or turn it on for a repo's leaves with \"projects\": [{{\"name\": \"<repo>\", \"mcp\": {{\"on\": [\"<server>\"]}}}}] (swarm mcp set does this for you)"
                    ));
                }
            } else {
                errors.push(format!(
                    "{l}: settings must be a JSON object — e.g. \"settings\": {{\"env\": {{\"CLAUDE_CODE_DISABLE_1M_CONTEXT\": \"0\"}}}}"
                ));
            }
        }
        if let Some(lg) = t.get("leafGuard") {
            if lg.as_bool() != Some(false) {
                errors.push(format!(
                    "{l}: leafGuard only accepts false — e.g. \"leafGuard\": false to opt this task out of the engine's leaf guard"
                ));
            }
        }
        let _ = to_string_js;
    }
}
