use super::*;
use crate::temp_dir::swarm_temp_dir;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;

#[test]
fn manifest_distro_checks_windows_paths_and_mcp_roster_in_wsl() {
    let tmp = swarm_temp_dir("distro-").unwrap();
    let mut env = HashMap::new();
    env.insert("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string());
    let cfg = json!({
        "allowedRoots": ["/home/u/code"],
        "providers": { "claude": { "enabled": true } }
    });
    let mut probed = HashSet::new();
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut stdout = Vec::new();
    let child_plans = HashMap::new();
    let mut ctx = NormalizeCtx {
        cwd: &tmp,
        results_dir: &tmp,
        home: &tmp,
        cfg: &cfg,
        env: &env,
        default_timeout_ms: 60_000,
        cache: &[],
        headroom: None,
        catalog_fetched_at: None,
        child_plans: &child_plans,
        probed_guards: &mut probed,
        errors: &mut errors,
        warnings: &mut warnings,
        stdout_lines: &mut stdout,
    };

    let raw = vec![json!({
        "id": "a",
        "provider": "claude",
        "model": "sonnet",
        "prompt": r"Read C:\code\foo.rs",
        "allowedTools": "Read,mcp__claude_ai_Slack__post,mcp__plugin_superpowers__go,mcp__nonexistent_srv__search"
    })];
    let _ = normalize_tasks(&raw, &mut ctx, &|_| "task 'a'".to_string());

    assert!(
        warnings.iter().any(|w| w.contains("Windows drive path") && w.contains("wsl:ubuntu")),
        "expected Windows drive path warning in WSL; got: {warnings:?}"
    );
    assert!(
        warnings.iter().any(|w| w.contains("mcp__plugin_superpowers__go") && w.contains("plugin-provided")),
        "expected plugin MCP warning; got: {warnings:?}"
    );
    assert!(
        !warnings.iter().any(|w| w.contains("mcp__claude_ai_Slack__post"))
            && !errors.iter().any(|e| e.contains("mcp__claude_ai_Slack__post")),
        "mcp__claude_ai_* must be allowed silently"
    );
    assert!(
        errors.iter().any(|e| e.contains("mcp__nonexistent_srv__search") && e.contains("wsl:ubuntu") && e.contains("\"host\": \"windows\"")),
        "unknown user-scope MCP must be refused in WSL; got: {errors:?}"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn wsl_manifest_normalize_does_not_flag_https_urls_as_windows_paths() {
    let tmp = swarm_temp_dir("norm-url-").unwrap();
    let mut env = HashMap::new();
    env.insert("WSL_DISTRO_NAME".to_string(), "ubuntu".to_string());
    let cfg = json!({
        "allowedRoots": ["/home/u/code"],
        "providers": { "claude": { "enabled": true } }
    });
    let mut probed = HashSet::new();
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut stdout = Vec::new();
    let child_plans = HashMap::new();
    let mut ctx = NormalizeCtx {
        cwd: &tmp,
        results_dir: &tmp,
        home: &tmp,
        cfg: &cfg,
        env: &env,
        default_timeout_ms: 60_000,
        cache: &[],
        headroom: None,
        catalog_fetched_at: None,
        child_plans: &child_plans,
        probed_guards: &mut probed,
        errors: &mut errors,
        warnings: &mut warnings,
        stdout_lines: &mut stdout,
    };

    let raw = vec![json!({
        "id": "a",
        "provider": "claude",
        "model": "sonnet",
        "prompt": "Fetch https://example.com/api/v1 and file:///tmp/a.txt",
        "allowedTools": "Read"
    })];
    let _ = normalize_tasks(&raw, &mut ctx, &|_| "task 'a'".to_string());
    assert!(
        !warnings.iter().any(|w| w.contains("Windows drive path")),
        "https:// URLs must NOT trigger Windows drive path warning; got: {warnings:?}"
    );
    let _ = fs::remove_dir_all(&tmp);
}
