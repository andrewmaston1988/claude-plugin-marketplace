use super::*;
use crate::git::git;
use crate::temp_dir::swarm_temp_dir;
use crate::worktree::prepare_isolation;
use serde_json::json;
use std::collections::HashMap;
use std::fs;

fn empty_ctx<'a>(tmp: &'a Path, cfg: &'a Value, env: &'a HashMap<String, String>) -> InvocationContext<'a> {
    InvocationContext {
        config: cfg,
        env,
        plugin_root: tmp,
        schema_path: None,
        additional_dirs: &[],
        executable_override: Some("codex"),
    }
}

#[test]
fn codex_common_dir_added_for_linked_worktree_writer_only() {
    let tmp = swarm_temp_dir("codex-cdir-").unwrap();
    #[cfg(unix)]
    let tmp = fs::canonicalize(&tmp).unwrap_or(tmp);
    let repo = tmp.join("repo");
    fs::create_dir_all(&repo).unwrap();
    assert_eq!(git(&["init", "-b", "main"], &repo).status, Some(0));
    assert_eq!(git(&["config", "user.email", "t@t.local"], &repo).status, Some(0));
    assert_eq!(git(&["config", "user.name", "T"], &repo).status, Some(0));
    fs::write(repo.join("a.txt"), "hi\n").unwrap();
    assert_eq!(git(&["add", "."], &repo).status, Some(0));
    assert_eq!(git(&["commit", "-m", "init"], &repo).status, Some(0));
    let head = git(&["rev-parse", "HEAD"], &repo).stdout.trim().to_string();

    let wt = tmp.join("wt");
    prepare_isolation(&repo, &wt, "swarm/cdir-test", &head, false).unwrap();

    let cfg = json!({});
    let env = HashMap::new();
    let ctx = empty_ctx(&tmp, &cfg, &env);

    // Linked-worktree writer gets both --git-common-dir and its own --git-dir as --add-dir
    let wt_writer = build_codex_invocation(
        &json!({
            "id": "w",
            "model": "gpt-6.1-terra",
            "cwd": wt.to_string_lossy(),
            "allowedTools": "Read,Edit"
        }),
        "edit",
        &ctx,
    )
    .unwrap();
    let add_dirs: Vec<&str> = wt_writer
        .argv
        .windows(2)
        .filter(|w| w[0] == "--add-dir")
        .map(|w| w[1].as_str())
        .collect();
    assert!(
        add_dirs.iter().any(|d| d.contains(".git")),
        "linked-worktree writer must include .git dir in --add-dir; got: {add_dirs:?}"
    );
    assert!(add_dirs.len() >= 2, "expected both git-common-dir and git-dir; got: {add_dirs:?}");

    // Read-only leaf in linked worktree gets NO .git --add-dir
    let wt_ro = build_codex_invocation(
        &json!({
            "id": "ro",
            "model": "gpt-6.1-terra",
            "cwd": wt.to_string_lossy(),
            "allowedTools": "Read"
        }),
        "read",
        &ctx,
    )
    .unwrap();
    let ro_adds: Vec<&str> = wt_ro
        .argv
        .windows(2)
        .filter(|w| w[0] == "--add-dir")
        .map(|w| w[1].as_str())
        .collect();
    assert!(
        !ro_adds.iter().any(|d| d.contains(".git")),
        "read-only leaf must not add .git dirs; got: {ro_adds:?}"
    );

    // Main-checkout writer gets NO .git --add-dir (git-common-dir == git-dir inside cwd)
    let main_writer = build_codex_invocation(
        &json!({
            "id": "mw",
            "model": "gpt-6.1-terra",
            "cwd": repo.to_string_lossy(),
            "allowedTools": "Read,Write"
        }),
        "write",
        &ctx,
    )
    .unwrap();
    let mw_adds: Vec<&str> = main_writer
        .argv
        .windows(2)
        .filter(|w| w[0] == "--add-dir")
        .map(|w| w[1].as_str())
        .collect();
    assert!(
        !mw_adds.iter().any(|d| d.contains(".git")),
        "main-checkout writer must not add .git dirs; got: {mw_adds:?}"
    );

    let _ = fs::remove_dir_all(&tmp);
}

#[cfg(windows)]
#[test]
fn codex_win_case_differing_additional_dirs_and_write_roots_dedup() {
    let tmp = swarm_temp_dir("codex-win-dedup-").unwrap();
    let run_dir = tmp.join("RunDir");
    fs::create_dir_all(&run_dir).unwrap();
    let upper = run_dir.to_string_lossy().to_uppercase();
    let lower_file = format!("{}\\report.md", run_dir.to_string_lossy().to_lowercase());

    let cfg = json!({});
    let env = HashMap::new();
    let ctx = InvocationContext {
        config: &cfg,
        env: &env,
        plugin_root: tmp.as_path(),
        schema_path: None,
        additional_dirs: &[upper],
        executable_override: Some("codex"),
    };
    let inv = build_codex_invocation(
        &json!({
            "id": "w",
            "model": "gpt-6.1-terra",
            "cwd": tmp.to_string_lossy(),
            "allowedTools": "Read,Write",
            "writeRoots": [{ "path": lower_file, "kind": "file" }]
        }),
        "write",
        &ctx,
    )
    .unwrap();
    let add_dirs: Vec<String> = inv
        .argv
        .windows(2)
        .filter(|w| w[0] == "--add-dir")
        .map(|w| w[1].to_ascii_lowercase())
        .collect();
    let count = add_dirs.iter().filter(|d| d.ends_with("rundir")).count();
    assert_eq!(count, 1, "Windows case-differing --add-dir must deduplicate; got: {add_dirs:?}");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn codex_settings_env_merge_and_write_guard_roots_isolation() {
    let tmp = swarm_temp_dir("codex-set-").unwrap();
    let cfg = json!({ "env": { "SHARED": "from-cfg", "ONLY_CFG": "1" } });
    let mut env = HashMap::new();
    env.insert("SWARM_WRITE_GUARD_ROOTS".to_string(), r#"["/leaked/parent"]"#.to_string());
    let ctx = empty_ctx(&tmp, &cfg, &env);

    // Reader must clear SWARM_WRITE_GUARD_ROOTS (no parent leak) and merge task.settings.env over cfg.env
    let ro = build_codex_invocation(
        &json!({
            "id": "ro",
            "model": "gpt-6.1-terra",
            "cwd": tmp.to_string_lossy(),
            "allowedTools": "Read",
            "settings": { "env": { "SHARED": "from-task", "ONLY_TASK": "2" } }
        }),
        "read",
        &ctx,
    )
    .unwrap();
    assert_eq!(ro.env.get("SWARM_WRITE_GUARD_ROOTS").map(String::as_str), Some(""));
    assert_eq!(ro.env.get("SHARED").map(String::as_str), Some("from-task"));
    assert_eq!(ro.env.get("ONLY_CFG").map(String::as_str), Some("1"));
    assert_eq!(ro.env.get("ONLY_TASK").map(String::as_str), Some("2"));

    // Non-env settings key refused for Codex
    let bad_key = build_codex_invocation(
        &json!({
            "id": "bk",
            "model": "gpt-6.1-terra",
            "cwd": tmp.to_string_lossy(),
            "settings": { "hooks": {} }
        }),
        "x",
        &ctx,
    );
    assert!(bad_key.is_err(), "non-env settings key must be refused for Codex");

    let _ = fs::remove_dir_all(&tmp);
}
