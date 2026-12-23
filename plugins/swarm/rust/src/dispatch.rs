use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

use crate::governance::{CwdAllowed, GovernanceIo, cwd_allowed};
use crate::invocation::{Invocation, InvocationContext, build_invocation_for_provider};
use crate::process::win_cmd::{Spawnable, to_spawnable};
use crate::provider::ProviderKind;
use crate::providers::allowed_roots_for;
use crate::runner::{has_registered_parser, resolve_runner};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dispatch {
    pub argv: Vec<String>,
    pub env: HashMap<String, String>,
    pub provider: String,
    pub model: String,
    pub runner: String,
    pub parser: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchError {
    pub message: String,
    pub code: Option<&'static str>,
}

impl std::fmt::Display for DispatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub struct DispatchOptions<'a> {
    pub plugin_root: &'a Path,
    pub env: &'a HashMap<String, String>,
    pub schema_path: Option<&'a Path>,
    pub additional_dirs: &'a [String],
    pub executable_override: Option<&'a str>,
    pub governance_io: &'a GovernanceIo<'a>,
}

/// Port of `validateDispatchPolicy` (`src/dispatch.mjs:25-61`).
pub fn validate_dispatch_policy(
    task: &Value,
    provider: &str,
    model: &str,
    cfg: &Value,
    env: &HashMap<String, String>,
    governance_io: &GovernanceIo<'_>,
) -> Result<(), DispatchError> {
    let problems = ProviderKind::parse(provider)
        .map(|k| k.validate_task(task, env, None))
        .unwrap_or_default();
    if !problems.is_empty() {
        return Err(DispatchError {
            message: format!("provider '{provider}' rejected task: {}", problems.join("; ")),
            code: None,
        });
    }
    let allowed = allowed_roots_for(cfg, provider);
    let canonical_block = cfg
        .get("providers")
        .and_then(|p| p.get(provider))
        .is_some_and(Value::is_object);
    let root_gate = provider == "codex"
        || canonical_block
        || allowed.roots.as_ref().is_some_and(|r| !r.is_empty());
    let cwd = task
        .get("originalCwd")
        .or_else(|| task.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    if root_gate {
        let mapped_cwd = cwd.map(|c| crate::governance::logical_cwd_for_governance(c, env));
        let result = match (mapped_cwd.as_deref(), allowed.roots.as_deref()) {
            (Some(c), Some(roots)) => cwd_allowed(c, roots, governance_io),
            _ => CwdAllowed::OutsideRoots,
        };
        match result {
            CwdAllowed::Allowed => {}
            CwdAllowed::LookupFailed(err) => {
                return Err(DispatchError {
                    message: format!(
                        "governance: git repo lookup failed for cwd '{}' — {err}",
                        cwd.unwrap_or("")
                    ),
                    code: Some("GOVERNANCE_LOOKUP_FAILED"),
                });
            }
            CwdAllowed::OutsideRoots => {
                return Err(DispatchError {
                    message: format!(
                        "governance: provider '{provider}' model '{model}' cannot dispatch from '{}' — cwd is not under any {} entry",
                        cwd.unwrap_or(""),
                        allowed.denied_by
                    ),
                    code: None,
                });
            }
        }
    }
    Ok(())
}

/// The worktree a leaf was given, set at launch.
pub const TREE_ROOT_FIELD: &str = "treeRoot";

/// Let a leaf that writes reach its whole tree and its `outputDir`: it may start in a subfolder,
/// and Codex's sandbox otherwise allows only that folder. Added after validation, because Cursor
/// and Antigravity refuse roots an author declares.
fn with_write_roots(task: &Value) -> Value {
    let mut out = task.clone();
    if task.get("isDigest").and_then(Value::as_bool) == Some(true)
        || !crate::manifest::task_policy::has_write_tools(task.get("allowedTools").and_then(Value::as_str))
    {
        return out;
    }
    let mut roots = task.get("writeRoots").and_then(Value::as_array).cloned().unwrap_or_default();
    for field in [TREE_ROOT_FIELD, "outputDir"] {
        let Some(dir) = task.get(field).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let key = crate::roots::normalize_for_compare(dir);
        let held = |r: &Value| {
            r.get("path").and_then(Value::as_str).is_some_and(|p| crate::roots::normalize_for_compare(p) == key)
        };
        if !roots.iter().any(held) {
            roots.push(serde_json::json!({ "path": dir, "kind": "directory" }));
        }
    }
    if !roots.is_empty() {
        out["writeRoots"] = Value::Array(roots);
    }
    out
}

/// Port of `buildDispatch` (`src/dispatch.mjs:68-97`).
pub fn build_dispatch(
    task: &Value,
    prompt: &str,
    cfg: &Value,
    opts: &DispatchOptions<'_>,
) -> Result<Dispatch, DispatchError> {
    let provider = task
        .get("provider")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DispatchError {
            message: "task is missing resolved provider".to_string(),
            code: None,
        })?;
    let model = task
        .get("model")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DispatchError {
            message: "task is missing resolved model".to_string(),
            code: None,
        })?;

    validate_dispatch_policy(task, provider, model, cfg, opts.env, opts.governance_io)?;
    let runner_id = resolve_runner(provider, None, None).map_err(|message| DispatchError {
        message,
        code: None,
    })?;
    let ctx = InvocationContext {
        config: cfg,
        env: opts.env,
        plugin_root: opts.plugin_root,
        schema_path: opts.schema_path,
        additional_dirs: opts.additional_dirs,
        executable_override: opts.executable_override,
    };
    let task_owned = with_write_roots(task);
    let effective_task = &task_owned;
    let Invocation {
        argv,
        env,
        runner,
        parser,
    } = build_invocation_for_provider(provider, effective_task, prompt, &ctx).map_err(|message| {
        DispatchError {
            message,
            code: None,
        }
    })?;
    let effective_parser = if parser.is_empty() {
        runner_id.to_string()
    } else {
        parser
    };
    if !has_registered_parser(&effective_parser) {
        return Err(DispatchError {
            message: format!("runner '{runner}' has no registered parser '{effective_parser}'"),
            code: None,
        });
    }
    Ok(Dispatch {
        argv,
        env,
        provider: provider.to_string(),
        model: model.to_string(),
        runner,
        parser: effective_parser,
    })
}

/// Resolve platform spawnable command + args via 4A's `process::win_cmd::to_spawnable`.
pub fn dispatch_to_spawnable(
    dispatch: &Dispatch,
    node_exe: &str,
    cache: Option<&mut HashMap<String, String>>,
) -> Result<Spawnable, String> {
    to_spawnable(&dispatch.argv, node_exe, cache)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::RepoLookup;
    use crate::invocation::CursorTreeGuard;
    use serde_json::json;
    use std::path::PathBuf;

    fn allow_all_io() -> GovernanceIo<'static> {
        static LOOKUP: fn(&Path) -> RepoLookup = |_| RepoLookup::None("not-a-repo");
        GovernanceIo {
            home: PathBuf::from("/tmp/swarm-home"),
            tree_roots: vec![],
            repo_lookup: &LOOKUP,
            retry_delay_ms: 0,
        }
    }

    #[test]
    fn claude_verifier_and_writer_invocations_match_contract() {
        let cfg = json!({
            "allowedRoots": ["/repo"],
            "disable1mContext": false,
            "providers": { "claude": { "enabled": true } }
        });
        let env = HashMap::new();
        let gov = allow_all_io();
        let opts = DispatchOptions {
            plugin_root: Path::new("/plugin"),
            env: &env,
            schema_path: None,
            additional_dirs: &[],
            executable_override: None,
            governance_io: &gov,
        };
        let task = json!({
            "id": "v1",
            "provider": "claude",
            "model": "claude-sonnet-4-6",
            "role": "verifier",
            "cwd": "/repo",
            "contextWindow": "1m",
            "allowedTools": "Read,Bash(git log:*)",
            "mcpOff": ["scout"],
            "pluginsOff": ["foo"],
            "returns": { "type": "object", "properties": { "ok": { "type": "boolean" } } }
        });
        let d = build_dispatch(&task, "check this", &cfg, &opts).unwrap();
        assert_eq!(d.runner, "claude");
        assert_eq!(d.parser, "claude");
        assert!(d.argv.contains(&"claude-sonnet-4-6[1m]".to_string()));
        assert!(d.argv.contains(&"--tools".to_string()));
        assert!(d.argv.contains(&"Read,Bash,StructuredOutput,ToolSearch".to_string()));
        assert!(d.argv.contains(&"--disable-slash-commands".to_string()));
        assert!(d.argv.contains(&"--json-schema".to_string()));
        let settings_idx = d.argv.iter().position(|a| a == "--settings").unwrap() + 1;
        let settings: Value = serde_json::from_str(&d.argv[settings_idx]).unwrap();
        assert_eq!(settings["outputStyle"], "default");
        assert_eq!(settings["deniedMcpServers"][0]["serverName"], "scout");
        assert_eq!(settings["enabledPlugins"]["foo"], false);
        assert_eq!(settings["env"]["CLAUDE_CODE_DISABLE_1M_CONTEXT"], "0");
    }

    #[test]
    fn codex_and_antigravity_invocations_and_governance_refusal() {
        let cfg = json!({
            "allowedRoots": ["/repo"],
            "providers": {
                "codex": { "enabled": true, "path": "/bin/codex" },
                "antigravity": { "enabled": true, "path": "/bin/agy" }
            }
        });
        let env = HashMap::new();
        let gov = allow_all_io();
        let schema = PathBuf::from("/tmp/s.json");
        let opts = DispatchOptions {
            plugin_root: Path::new("/plugin"),
            env: &env,
            schema_path: Some(&schema),
            additional_dirs: &[],
            executable_override: None,
            governance_io: &gov,
        };
        let codex_task = json!({
            "id": "c1",
            "provider": "codex",
            "model": "gpt-6.2-sol",
            "cwd": "/repo",
            "returns": { "type": "object" },
            "writeRoots": [{ "kind": "directory", "path": "/repo/sub" }]
        });
        let d = build_dispatch(&codex_task, "do it", &cfg, &opts).unwrap();
        assert_eq!(d.argv[0], "/bin/codex");
        assert!(d.argv.contains(&"--sandbox".to_string()));
        assert!(d.argv.contains(&"read-only".to_string()));
        assert!(d.argv.contains(&"--output-schema".to_string()));
        assert_eq!(d.env.get("SWARM_WRITE_GUARD_ROOTS").map(String::as_str), Some(r#"["/repo/sub"]"#));

        let agy_task = json!({
            "id": "a1",
            "provider": "antigravity",
            "model": "gemini-4-neon-high",
            "cwd": "/repo/tree",
            "originalCwd": "/repo",
            "worktreeName": "wt-1",
            "allowedTools": "Edit,Read"
        });
        let da = build_dispatch(&agy_task, "edit", &cfg, &opts).unwrap();
        assert_eq!(da.argv[0], "/bin/agy");
        assert!(da.argv.contains(&"--settings".to_string()));

        // Governance refuses cwd outside allowedRoots
        let outside = json!({ "id": "x", "provider": "codex", "model": "gpt-6.2-sol", "cwd": "/elsewhere" });
        let err = build_dispatch(&outside, "hi", &cfg, &opts).unwrap_err();
        assert!(err.message.contains("cannot dispatch from '/elsewhere'"));
    }

    #[test]
    fn cursor_tree_guard_writes_and_restores_cleanly() {
        let dir = crate::temp_dir::swarm_temp_dir("cursor-guard-test").unwrap();
        assert!(!dir.join(".cursor").exists());
        {
            let _guard = CursorTreeGuard::install(&dir, Path::new("/plugin/bin/swarm-hook.cmd")).unwrap();
            assert!(dir.join(".cursor/hooks.json").exists());
            assert!(dir.join(".cursor/cli.json").exists());
            let cli: Value = serde_json::from_str(&std::fs::read_to_string(dir.join(".cursor/cli.json")).unwrap()).unwrap();
            assert_eq!(cli["permissions"]["allow"], json!(["Shell(*)"]));
            assert_eq!(cli["permissions"]["deny"], json!([]));
        }
        assert!(!dir.join(".cursor").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn codex_writer_with_output_dir_grants_add_dir_and_write_guard_root() {
        let cfg = json!({
            "allowedRoots": ["/repo"],
            "providers": { "codex": { "enabled": true, "path": "/bin/codex" } }
        });
        let env = HashMap::new();
        let gov = allow_all_io();
        let opts = DispatchOptions {
            plugin_root: Path::new("/plugin"),
            env: &env,
            schema_path: None,
            additional_dirs: &[],
            executable_override: None,
            governance_io: &gov,
        };
        let gate = json!({
            "id": "gate",
            "provider": "codex",
            "model": "gpt-6.2-sol",
            "cwd": "/repo",
            "allowedTools": "Read,Bash",
            "outputDir": "/mnt/c/Users/Andrew/.code-review/bundles/r2"
        });
        let d = build_dispatch(&gate, "write report.md", &cfg, &opts).unwrap();
        assert!(
            d.argv.windows(2).any(|w| w == ["--add-dir", "/mnt/c/Users/Andrew/.code-review/bundles/r2"]),
            "Codex writer with outputDir must pass --add-dir <outputDir>; got: {:?}",
            d.argv
        );
        let guard = d.env.get("SWARM_WRITE_GUARD_ROOTS").map(String::as_str).unwrap_or("");
        assert!(
            guard.contains("/mnt/c/Users/Andrew/.code-review/bundles/r2"),
            "Codex writer with outputDir must include outputDir in SWARM_WRITE_GUARD_ROOTS; got: {guard}"
        );
    }

    #[test]
    fn a_leaf_in_a_subfolder_dispatches_on_every_runner_with_its_whole_tree_writable() {
        for (provider, model) in
            [("codex", "gpt-6.2-sol"), ("cursor", "composer-2"), ("antigravity", "gemini-3-pro"), ("claude", "claude-sonnet-5-6")]
        {
            let cfg = json!({
                "allowedRoots": ["/repo"],
                "providers": { provider: { "enabled": true, "path": "/bin/x", "allowedRoots": ["/repo"] } }
            });
            let env = HashMap::new();
            let gov = allow_all_io();
            let opts = DispatchOptions {
                plugin_root: Path::new("/plugin"),
                env: &env,
                schema_path: None,
                additional_dirs: &[],
                executable_override: Some("/bin/x"),
                governance_io: &gov,
            };
            let task = json!({
                "id": "t", "provider": provider, "model": model, "allowedTools": "Read,Edit",
                "cwd": "/repo/tree/sub", TREE_ROOT_FIELD: "/repo/tree"
            });
            let d = build_dispatch(&task, "go", &cfg, &opts)
                .unwrap_or_else(|e| panic!("{provider} refused: {}", e.message));
            // Cursor and Antigravity take no roots, so for them dispatching at all is the check.
            let granted = format!("{:?} {:?}", d.argv, d.env);
            let confined = matches!(provider, "codex" | "claude");
            assert!(!confined || granted.replace('\\', "").contains(r#""/repo/tree""#), "{provider}: {granted}");
        }
    }
}
