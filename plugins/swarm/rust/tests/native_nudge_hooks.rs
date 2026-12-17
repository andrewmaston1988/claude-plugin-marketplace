mod common;

use common::{Install, run};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn write_file(dir: &Path, rel: &str, content: &str) {
    Install::write_file(dir, rel, content);
}

fn real_path(p: &Path) -> PathBuf {
    Install::real_path(p)
}

fn runs_key_for(p: &Path) -> String {
    p.to_string_lossy()
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':') { '-' } else { c })
        .collect()
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .env("GIT_AUTHOR_DATE", "2026-12-17T10:00:00Z")
        .env("GIT_COMMITTER_DATE", "2026-12-17T10:00:00Z")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn make_git_only_path(base: &Path) -> PathBuf {
    let dir = base.join("git-only-path");
    fs::create_dir_all(&dir).unwrap();
    let finder = if cfg!(windows) { "where" } else { "which" };
    let out = Command::new(finder).arg("git").output().unwrap();
    let git_bin = String::from_utf8_lossy(&out.stdout)
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    let git_path = PathBuf::from(&git_bin);
    if git_path.exists() {
        #[cfg(windows)]
        {
            if let Some(parent) = git_path.parent() {
                if !parent.join("node.exe").exists() {
                    return parent.to_path_buf();
                }
            }
        }
        #[cfg(unix)]
        {
            let link = dir.join("git");
            let _ = std::os::unix::fs::symlink(&git_path, &link);
        }
    }
    dir
}

fn seed_kept_run(
    state: &Path,
    root: &str,
    repo: &Path,
    run_name: &str,
    launcher: &str,
    live: bool,
    with_tree: bool,
    nudged_by: Option<&str>,
    waived: bool,
) {
    let enc = runs_key_for(repo);
    let run_rel = format!("{root}/{enc}/{run_name}");
    let tree_rel = format!(".worktrees/{enc}/{run_name}/leaf-a");
    let tree_abs = state.join(&tree_rel);
    if with_tree {
        fs::create_dir_all(&tree_abs).unwrap();
        write_file(state, &format!("{tree_rel}/.git"), "gitdir: /dev/null\n");
    }
    write_file(
        state,
        &format!("{run_rel}/results/leaf-a.json"),
        &json!({ "id": "leaf-a", "ok": true }).to_string(),
    );
    if live {
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        write_file(state, &format!("{run_rel}/heartbeat"), &now_ms.to_string());
    } else {
        let kept = if with_tree {
            json!([{ "id": "leaf-a", "path": tree_abs }])
        } else {
            json!([])
        };
        write_file(
            state,
            &format!("{run_rel}/summary.json"),
            &json!({ "finished": "2026-12-17T10:00:00.000Z", "worktreesKept": kept }).to_string(),
        );
    }
    write_file(
        state,
        &format!("{run_rel}/run.log"),
        &format!(
            "{}\n",
            json!({ "event": "run-start", "ts": "2026-12-17T09:50:00.000Z", "repo": repo, "launcher": launcher })
        ),
    );
    if let Some(by) = nudged_by {
        write_file(state, &format!("{run_rel}/prune-nudged"), by);
    }
    if waived {
        write_file(
            state,
            &format!("{run_rel}/grade-waiver.json"),
            &json!({ "reason": "smoke" }).to_string(),
        );
    }
}

fn make_port_repo(base: &Path, name: &str) -> PathBuf {
    let dir = base.join(name);
    fs::create_dir_all(&dir).unwrap();
    let dir = real_path(&dir);
    git(&dir, &["init", "-q", "-b", "main"]);
    git(&dir, &["config", "user.email", "t@t.dev"]);
    git(&dir, &["config", "user.name", "Test"]);
    write_file(&dir, "base.txt", "base\n");
    git(&dir, &["add", "base.txt"]);
    git(&dir, &["commit", "-q", "-m", "init"]);
    dir
}

fn setup_landed_run(repo: &Path, state: &Path, ported: bool, dirty: bool, launcher: &str) {
    let enc = runs_key_for(repo);
    let run_rel = format!("output/{enc}/r1");
    let tree_abs = state.join("wt-a");
    let branch = "swarm/test-run/leaf-a";
    fs::create_dir_all(state).unwrap();
    git(repo, &["worktree", "add", "-q", "-b", branch, tree_abs.to_str().unwrap(), "main"]);
    write_file(&tree_abs, "feat.txt", "feature work\n");
    git(&tree_abs, &["add", "feat.txt"]);
    git(&tree_abs, &["commit", "-q", "-m", "leaf feature"]);
    let leaf_sha = git(&tree_abs, &["rev-parse", "HEAD"]);
    if dirty {
        write_file(&tree_abs, "dirty.txt", "uncommitted\n");
    }
    git(repo, &["checkout", "-q", "-B", "feature/port", "main"]);
    if ported {
        git(repo, &["cherry-pick", &leaf_sha]);
    }
    write_file(
        state,
        &format!("{run_rel}/summary.json"),
        &json!({
            "finished": "2026-12-17T10:00:00.000Z",
            "worktreesKept": [{ "id": "leaf-a", "branch": branch, "path": tree_abs, "repo": repo }],
            "tasks": [{ "id": "leaf-a", "state": "ok" }]
        })
        .to_string(),
    );
    write_file(
        state,
        &format!("{run_rel}/run.log"),
        &format!(
            "{}\n",
            json!({ "event": "run-start", "ts": "2026-12-17T09:50:00.000Z", "repo": repo, "launcher": launcher })
        ),
    );
}

#[test]
fn prune_and_grade_nudge_scenarios() {
    let install = Install::new();
    let repo = install.0.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let repo = real_path(&repo);
    git(&repo, &["init", "-q"]);
    let git_path = make_git_only_path(&install.0);

    let s1 = install.0.join("s-prune-1");
    seed_kept_run(&s1, "output", &repo, "run-1", "sess-1", false, true, None, false);
    seed_kept_run(&s1, "output", &repo, "run-other", "sess-2", false, true, None, false);
    let mut cmd = install.native_hook("UserPromptSubmit", "claude", "allow", &s1, "hooks/prune-nudge.mjs", &[]);
    cmd.env("PATH", &git_path).current_dir(&repo);
    let out = run(cmd, json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "UserPromptSubmit" }).to_string().as_bytes());
    let text = String::from_utf8(out.stdout).unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(
        text.contains("worktree") && text.contains("other"),
        "status={:?} stdout={text:?} stderr={err:?} git_path={git_path:?} repo={repo:?}",
        out.status
    );
    assert!(s1.join(format!("output/{}/run-1/prune-nudged", runs_key_for(&repo))).exists());

    // Second firing is silent because prune-nudged was written.
    let mut cmd2 = install.native_hook("UserPromptSubmit", "claude", "allow", &s1, "hooks/prune-nudge.mjs", &[]);
    cmd2.env("PATH", &git_path).current_dir(&repo);
    assert!(run(cmd2, json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "UserPromptSubmit" }).to_string().as_bytes()).stdout.is_empty());

    // Codex Stop blocks; Claude Stop is silent; agy Stop returns continue.
    let s2 = install.0.join("s-prune-stop");
    seed_kept_run(&s2, "runs", &repo, "run-legacy", "sess-1", false, true, None, false);
    let mut claude_stop = install.native_hook("Stop", "claude", "allow", &s2, "hooks/prune-nudge.mjs", &[]);
    claude_stop.env("PATH", &git_path).current_dir(&repo);
    assert!(run(claude_stop, json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "Stop" }).to_string().as_bytes()).stdout.is_empty());

    let mut codex_stop = install.native_hook("Stop", "claude", "allow", &s2, "hooks/prune-nudge.mjs", &[]);
    codex_stop.env("PATH", &git_path).current_dir(&repo);
    let codex_out = run(codex_stop, json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "Stop", "turn_id": "t1", "model": "gpt-6-luna" }).to_string().as_bytes());
    assert_eq!(serde_json::from_slice::<Value>(&codex_out.stdout).unwrap()["decision"], "block");

    let s3 = install.0.join("s-grade");
    seed_kept_run(&s3, "output", &repo, "run-1", "sess-1", false, false, None, false);
    let disabled = run(
        install.native_hook("UserPromptSubmit", "claude", "allow", &s3, "hooks/grade-nudge.mjs", &[]),
        json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "UserPromptSubmit" }).to_string().as_bytes(),
    );
    assert!(disabled.stdout.is_empty());

    write_file(&s3, "config.json", &json!({ "grading": { "enabled": true } }).to_string());
    let enabled = run(
        install.native_hook("UserPromptSubmit", "claude", "allow", &s3, "hooks/grade-nudge.mjs", &[]),
        json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "UserPromptSubmit" }).to_string().as_bytes(),
    );
    assert!(String::from_utf8(enabled.stdout).unwrap().to_lowercase().contains("grade"));

    let agy_grade = run(
        install.native_hook("Stop", "antigravity", "allow", &s3, "hooks/agy-hook.mjs", &["hooks/grade-nudge.mjs"]),
        json!({ "hookEventName": "Stop", "workspacePaths": [repo], "conversationId": "sess-1" }).to_string().as_bytes(),
    );
    assert_eq!(serde_json::from_slice::<Value>(&agy_grade.stdout).unwrap()["decision"], "continue");

    // Waived run is silent.
    let s4 = install.0.join("s-waived");
    write_file(&s4, "config.json", &json!({ "grading": { "enabled": true } }).to_string());
    seed_kept_run(&s4, "output", &repo, "run-1", "sess-1", false, false, None, true);
    let waived = run(
        install.native_hook("UserPromptSubmit", "claude", "allow", &s4, "hooks/grade-nudge.mjs", &[]),
        json!({ "cwd": repo, "session_id": "sess-1", "hook_event_name": "UserPromptSubmit" }).to_string().as_bytes(),
    );
    assert!(waived.stdout.is_empty());
}

#[test]
fn port_nudge_scenarios_without_node() {
    let install = Install::new();
    let git_path = make_git_only_path(&install.0);

    // 1. Ported landed run (git-only PATH — no Node).
    let repo1 = make_port_repo(&install.0, "p1");
    let state1 = real_path(&{
        let p = install.0.join("ps1");
        fs::create_dir_all(&p).unwrap();
        p
    });
    setup_landed_run(&repo1, &state1, true, false, "sess-1");
    let mut cmd = install.native_hook("PostToolUse", "claude", "allow", &state1, "hooks/port-nudge.mjs", &[]);
    cmd.env("PATH", &git_path).current_dir(&repo1);
    let out = run(
        cmd,
        json!({
            "hook_event_name": "PostToolUse",
            "tool_name": "Bash",
            "session_id": "sess-1",
            "cwd": repo1,
            "tool_input": { "command": "git cherry-pick abc123" }
        })
        .to_string()
        .as_bytes(),
    );
    assert!(out.status.success());
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(text.contains("is ported — all 1 branch landed"), "{text}");
    assert!(state1.join(format!("output/{}/r1/port-nudged", runs_key_for(&repo1))).exists());

    // 2. Dirty worktree blocks port-nudge.
    let repo2 = make_port_repo(&install.0, "p2");
    let state2 = real_path(&{
        let p = install.0.join("ps2");
        fs::create_dir_all(&p).unwrap();
        p
    });
    setup_landed_run(&repo2, &state2, true, true, "sess-1");
    let mut cmd2 = install.native_hook("PostToolUse", "claude", "allow", &state2, "hooks/port-nudge.mjs", &[]);
    cmd2.env("PATH", &git_path).current_dir(&repo2);
    let out2 = run(
        cmd2,
        json!({
            "hook_event_name": "PostToolUse",
            "tool_name": "Bash",
            "session_id": "sess-1",
            "cwd": repo2,
            "tool_input": { "command": "git cherry-pick abc123" }
        })
        .to_string()
        .as_bytes(),
    );
    assert!(out2.status.success() && out2.stdout.is_empty());

    // 3. Codex PostToolUse + PostToolUseFailure.
    let repo3 = make_port_repo(&install.0, "p3");
    let state3 = real_path(&{
        let p = install.0.join("ps3");
        fs::create_dir_all(&p).unwrap();
        p
    });
    setup_landed_run(&repo3, &state3, true, false, "codex");
    let mut cmd3 = install.native_hook("PostToolUseFailure", "claude", "allow", &state3, "hooks/port-nudge.mjs", &[]);
    cmd3.env("PATH", &git_path).current_dir(&repo3);
    let out3 = run(
        cmd3,
        json!({
            "hook_event_name": "PostToolUseFailure",
            "tool_name": "PowerShell",
            "session_id": "codex",
            "turn_id": "t",
            "model": "gpt-6-luna",
            "cwd": repo3,
            "tool_input": { "command": "git merge swarm/test-run/leaf-a" }
        })
        .to_string()
        .as_bytes(),
    );
    assert!(out3.status.success());
    let text3 = String::from_utf8(out3.stdout).unwrap();
    assert!(text3.contains("`r1` is ported"), "{text3}");
}

#[test]
fn ultraswarm_standing_usage_and_disabled_providers() {
    let install = Install::new();
    let root = install.0.join("us-root");
    let outside = install.0.join("us-out");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    let root = real_path(&root);
    let outside = real_path(&outside);

    let s_unconf = install.0.join("s-unconf");
    fs::create_dir_all(&s_unconf).unwrap();
    let setup_out = String::from_utf8(
        run(
            install.native_hook("SessionStart", "claude", "allow", &s_unconf, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "SessionStart", "cwd": root }).to_string().as_bytes(),
        )
        .stdout,
    )
    .unwrap();
    assert!(setup_out.contains("/swarm:swarm setup"));

    let s_armed = install.0.join("s-armed");
    write_file(
        &s_armed,
        "config.json",
        &json!({ "swarm": { "always": true }, "provider": { "allowedRoots": [root] } }).to_string(),
    );
    let armed = String::from_utf8(
        run(
            install.native_hook("SessionStart", "claude", "allow", &s_armed, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "SessionStart", "cwd": root }).to_string().as_bytes(),
        )
        .stdout,
    )
    .unwrap();
    assert!(armed.contains("swarm leaves launchable here"));

    let unarmed = String::from_utf8(
        run(
            install.native_hook("SessionStart", "claude", "allow", &s_armed, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "SessionStart", "cwd": outside }).to_string().as_bytes(),
        )
        .stdout,
    )
    .unwrap();
    assert!(unarmed.contains("cwd outside every allowedRoots"));

    let kw = String::from_utf8(
        run(
            install.native_hook("UserPromptSubmit", "claude", "allow", &s_armed, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "UserPromptSubmit", "prompt": "please ULTRASWARM this", "cwd": root })
                .to_string()
                .as_bytes(),
        )
        .stdout,
    )
    .unwrap();
    assert!(kw.contains("`ultraswarm` in this prompt"));

    for prompt in ["ordinary prompt", "edit hooks/ultraswarm.mjs", "see ultraswarm-notes"] {
        let neg = run(
            install.native_hook("UserPromptSubmit", "claude", "allow", &s_armed, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "UserPromptSubmit", "prompt": prompt, "cwd": root })
                .to_string()
                .as_bytes(),
        );
        assert!(neg.stdout.is_empty(), "{prompt}");
    }

    let mut corr = install.native_hook("SessionStart", "claude", "allow", &s_armed, "hooks/ultraswarm.mjs", &[]);
    corr.env("CORRELATION_ID", "leaf-123");
    assert!(run(corr, json!({ "hook_event_name": "SessionStart", "cwd": root }).to_string().as_bytes()).stdout.is_empty());

    let s_usage = install.0.join("s-usage");
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let future_reset = "2099-01-01T00:00:00.000Z";
    write_file(
        &s_usage,
        "config.json",
        &json!({
            "swarm": { "always": true },
            "allowedRoots": [root],
            "providers": {
                "claude": { "enabled": true },
                "ollama": { "enabled": true, "cloud": { "ollama": { "enabled": true } } },
                "antigravity": { "enabled": true }
            }
        })
        .to_string(),
    );
    write_file(
        &s_usage,
        "quota-cache.json",
        &json!({ "fetchedAt": now_ms - 10_000, "result": { "exhausted": true, "limits": [{ "kind": "weekly_all", "percent": 100, "resetsAt": future_reset }] } }).to_string(),
    );
    write_file(
        &s_usage,
        "ollama-usage.json",
        &json!({ "fetchedAt": now_ms - 10_000, "result": { "state": "ok", "sessionPctUsed": 100, "sessionResetsAt": future_reset, "weeklyPctUsed": 40, "resetsAt": future_reset } }).to_string(),
    );
    write_file(
        &s_usage,
        "antigravity-usage.json",
        &json!({ "fetchedAt": now_ms - 10_000, "result": { "provider": "antigravity", "buckets": [{ "kind": "weekly", "percent": 100, "resetsAt": future_reset, "scope": "gemini" }] } }).to_string(),
    );
    let usage_out = String::from_utf8(
        run(
            install.native_hook("SessionStart", "claude", "allow", &s_usage, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "SessionStart", "cwd": root }).to_string().as_bytes(),
        )
        .stdout,
    )
    .unwrap();
    assert!(usage_out.contains("claude: weekly allowance exhausted"));
    assert!(usage_out.contains("ollama: session limit reached"));
    assert!(usage_out.contains("antigravity: weekly allowance exhausted"));

    // Disabled providers never appear in ultraswarm output even when their caches are exhausted.
    let s_only_codex = install.0.join("s-only-codex");
    write_file(
        &s_only_codex,
        "config.json",
        &json!({
            "swarm": { "always": true },
            "allowedRoots": [root],
            "providers": {
                "claude": { "enabled": false },
                "ollama": { "enabled": false, "cloud": { "ollama": { "enabled": false } } },
                "codex": { "enabled": true }
            }
        })
        .to_string(),
    );
    write_file(
        &s_only_codex,
        "quota-cache.json",
        &json!({ "fetchedAt": now_ms - 10_000, "result": { "exhausted": true, "limits": [{ "kind": "weekly_all", "percent": 100, "resetsAt": future_reset }] } }).to_string(),
    );
    write_file(
        &s_only_codex,
        "ollama-usage.json",
        &json!({ "fetchedAt": now_ms - 10_000, "result": { "state": "ok", "sessionPctUsed": 100, "sessionResetsAt": future_reset } }).to_string(),
    );
    let codex_only = String::from_utf8(
        run(
            install.native_hook("SessionStart", "claude", "allow", &s_only_codex, "hooks/ultraswarm.mjs", &[]),
            json!({ "hook_event_name": "SessionStart", "cwd": root }).to_string().as_bytes(),
        )
        .stdout,
    )
    .unwrap()
    .to_lowercase();
    assert!(!codex_only.contains("claude: weekly"));
    assert!(!codex_only.contains("ollama: session"));
}
