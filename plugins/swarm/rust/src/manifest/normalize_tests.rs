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

#[test]
fn conflict_remedy_renders_real_paths_and_quotes_spaces() {
    let dirs = vec![
        std::path::PathBuf::from("/home/u/.swarm/output/repo/my run-1"),
        std::path::PathBuf::from("/home/u/.swarm/runs/repo/my run-1"),
    ];
    let msg = crate::manifest::conflict_remedy(&dirs);
    assert!(!msg.contains("<dir>"), "must substitute real dirs; got: {msg}");
    assert!(msg.contains("my run-1"));
    assert!(msg.contains("swarm status"));
}

#[test]
fn load_manifest_rejects_invalid_digest_report_type() {
    let tmp = swarm_temp_dir("dig-rep-").unwrap();
    #[cfg(unix)]
    let tmp = fs::canonicalize(&tmp).unwrap_or(tmp);
    assert_eq!(crate::git::git(&["init", "-b", "main"], &tmp).status, Some(0));
    let plan = tmp.join("plan.json");
    fs::write(
        &plan,
        serde_json::to_string(&json!({
            "resultsDir": tmp.join("out").to_string_lossy(),
            "cwd": tmp.to_string_lossy(),
            "digest": { "provider": "claude", "model": "sonnet", "report": 3 },
            "tasks": [{ "id": "a", "compute": "1 == 1" }]
        }))
        .unwrap(),
    )
    .unwrap();
    let cfg = json!({ "allowedRoots": [tmp.to_string_lossy()], "providers": { "claude": { "enabled": true } } });
    let env = HashMap::new();
    let res = crate::manifest::loader::load_manifest(
        &plan.to_string_lossy(),
        &cfg,
        &tmp,
        &crate::manifest::loader::LoadOptions {
            args: None,
            from_registry: false,
            ref_name: None,
            cache: &[],
            headroom: None,
            preview_resume: false,
            home: &tmp,
            env: &env,
            platform: "linux",
        },
    );
    let err = match res {
        Err(e) => e,
        Ok(_) => panic!("digest.report=3 must fail validation"),
    };
    assert!(
        err.errors.iter().any(|e| e.contains("digest.report")),
        "expected digest.report error; got: {:?}",
        err.errors
    );
    let _ = fs::remove_dir_all(&tmp);
}
