use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use crate::wsl::plugin_copy::has_executable_binary;
use crate::wsl::protocol::ExecFrame;
use crate::wsl::run_record::{
    RECORD_ENV, branch_transfers, hands_back, record_for, watch_results_dir,
};

/// Spawn `<copy_dir>/bin/swarm <cmd> <argv...>` with translated environment and stream
/// stdout/stderr lines as NDJSON `ExecFrame`s, killing the child if `abort_rx` fires.
pub async fn run_engine_in_copy(
    copy_dir: &Path,
    cmd: &str,
    argv: &[String],
    cwd: &Path,
    env_pairs: &[(String, String)],
    emit: mpsc::UnboundedSender<ExecFrame>,
    mut abort_rx: oneshot::Receiver<()>,
) -> i32 {
    let bin = copy_dir.join("bin").join("swarm");
    if !has_executable_binary(copy_dir) {
        let _ = emit.send(ExecFrame::err(format!(
            "swarm: WSL plugin copy at {} has no executable bin/swarm yet — wait for the in-distro fetch or run swarm service install",
            copy_dir.display()
        )));
        return 1;
    }

    let mut command = Command::new(&bin);
    command
        .arg("--plugin-root")
        .arg(copy_dir)
        .arg(cmd)
        .args(argv)
        .current_dir(cwd)
        .env_remove("SWARM_CONFIRM_KEY")
        .env_remove("SWARM_CONFIRM_REF")
        .env_remove("SWARM_CONFIRMED")
        .env_remove(RECORD_ENV)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in env_pairs {
        command.env(k, v);
    }

    let mut child = match command.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = emit.send(ExecFrame::err(format!(
                "swarm: could not spawn {}: {e}",
                bin.display()
            )));
            return 1;
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let tx_out = emit.clone();
    let out_task = tokio::spawn(async move {
        if let Some(s) = stdout {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx_out.send(ExecFrame::out(line)).is_err() {
                    break;
                }
            }
        }
    });
    let tx_err = emit.clone();
    let err_task = tokio::spawn(async move {
        if let Some(s) = stderr {
            let mut lines = BufReader::new(s).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx_err.send(ExecFrame::err(line)).is_err() {
                    break;
                }
            }
        }
    });

    let code = tokio::select! {
        status = child.wait() => {
            match status {
                Ok(s) => s.code().unwrap_or(1),
                Err(_) => 1,
            }
        }
        _ = &mut abort_rx => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            130
        }
    };

    let _ = out_task.await;
    let _ = err_task.await;
    code
}

/// Tells the engine here that the machine that sent the command has checked what only it can.
pub const HOST_CHECKED_ENV: &str = "SWARM_HOST_CHECKED";

pub const ALLOWED_EXEC_CMDS: &[&str] = &[
    "run",
    "status",
    "wait",
    "report",
    "ask",
    "models",
    "quota",
    "usage",
    "prune",
    "stop",
    "mcp",
    "plugins",
    "validate",
    "migrate-home",
];

fn trusted_plugin_root(default_root: &Path, requested: Option<&str>) -> Result<PathBuf, String> {
    let Some(raw) = requested.filter(|s| !s.trim().is_empty()) else {
        return Ok(default_root.to_path_buf());
    };
    let req_path = PathBuf::from(raw);
    let canon_req = std::fs::canonicalize(&req_path)
        .map_err(|e| format!("invalid pluginRoot {raw}: {e}"))?;
    let parent_trust = default_root.parent().unwrap_or(default_root);
    let canon_trust = std::fs::canonicalize(parent_trust).unwrap_or_else(|_| parent_trust.to_path_buf());
    if !canon_req.starts_with(&canon_trust) {
        return Err(format!(
            "refusing untrusted pluginRoot outside {}",
            canon_trust.display()
        ));
    }
    Ok(canon_req)
}

/// Compute the confirm key over the requester's ORIGINAL manifest file plus any child
/// manifests (`tasks[*].manifest`) and `--args`, before staging a translated copy whose
/// per-call snapshot path would otherwise change the hash between preview and `--confirm`.
pub fn compute_wsl_confirm_key(manifest_path: &Path, argv: &[String]) -> Option<String> {
    let mut files = vec![manifest_path.to_path_buf()];
    if let Ok(raw) = std::fs::read_to_string(manifest_path)
        && let Ok(doc) = serde_json::from_str::<Value>(&raw)
        && let Some(tasks) = doc.get("tasks").and_then(Value::as_array)
    {
        let base = manifest_path.parent().unwrap_or_else(|| Path::new("."));
        for t in tasks {
            if let Some(rel) = t.get("manifest").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let child = crate::paths::resolve_from(base, rel);
                if child.is_file() {
                    files.push(child);
                }
            }
        }
    }
    let parsed_args: Option<Value> = crate::flags::get_flag("args", argv)
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    crate::validated::validation_key(&files, parsed_args.as_ref()).ok()
}

/// The caller's manifest spelling, before path translation: the `confirm:` line names it
/// instead of the staged copy the service runs and deletes with the run.
pub fn confirm_ref_env(argv: &[String]) -> Option<(String, String)> {
    let manifest = argv.iter().find(|a| !a.starts_with('-'))?;
    Some(("SWARM_CONFIRM_REF".to_string(), manifest.clone()))
}

/// Stage a copy of a manifest JSON with Windows paths (`cwd`, `mustRead`, `prompt`, etc.)
/// translated via `PathTranslator::inbound_value` (repo paths -> WSL snapshot worktree,
/// other Windows paths -> `/mnt/<drive>/...`), preserving the original filename so
/// `default_results_dir` keeps `<stem>-<n>`.
pub fn stage_translated_manifest(
    manifest_path: &Path,
    service_dir: &Path,
    translator: &mut crate::wsl::translate::PathTranslator,
) -> Option<(PathBuf, PathBuf)> {
    let raw = std::fs::read_to_string(manifest_path).ok()?;
    let doc: Value = serde_json::from_str(&raw).ok()?;
    let translated = translator.inbound_value(&doc, "");
    if translated == doc {
        return None;
    }
    let stage_dir = crate::temp_dir::swarm_temp_dir_in(service_dir, "manifest-").ok()?;
    let fname = manifest_path
        .file_name()
        .unwrap_or_else(|| std::ffi::OsStr::new("manifest.json"));
    let staged_file = stage_dir.join(fname);
    let body = crate::json::to_pretty_js(&translated);
    if std::fs::write(&staged_file, body).is_err() {
        let _ = std::fs::remove_dir_all(&stage_dir);
        return None;
    }
    Some((stage_dir, staged_file))
}

/// Default in-process `/exec` handler wired into `ServiceConfig`.
/// Performs command allowlist validation, plugin-root trust check, path-map
/// argv translation, snapshot worktree checkout, derived config staging, and confirm-token forwarding.
pub fn make_default_exec_handler(
    plugin_root: PathBuf,
    state_dir: PathBuf,
    clone_root: Option<PathBuf>,
    service_dir: Option<PathBuf>,
) -> crate::wsl::service::ExecHandler {
    std::sync::Arc::new(move |req: Value, emit, abort_rx| {
        let default_root = plugin_root.clone();
        let state = state_dir.clone();
        let clones = clone_root.clone();
        let svc_dir = service_dir.clone();
        Box::pin(async move {
            let cmd = req
                .get("cmd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if cmd.is_empty() || !ALLOWED_EXEC_CMDS.contains(&cmd.as_str()) {
                let _ = emit.send(ExecFrame::err(&format!(
                    "swarm: exec refused unsupported command {cmd:?}"
                )));
                return 1;
            }
            let effective_root = match trusted_plugin_root(
                &default_root,
                req.get("pluginRoot").and_then(Value::as_str),
            ) {
                Ok(r) => r,
                Err(e) => {
                    let _ = emit.send(ExecFrame::err(&format!("swarm: {e}")));
                    return 1;
                }
            };
            let mut argv: Vec<String> = req
                .get("argv")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let caller_ref = confirm_ref_env(&argv);
            if let Some(pairs) = req.get("pathMap").and_then(Value::as_array) {
                let map: Vec<(String, String)> = pairs
                    .iter()
                    .filter_map(|p| {
                        let a = p.as_array()?;
                        Some((a.first()?.as_str()?.to_string(), a.get(1)?.as_str()?.to_string()))
                    })
                    .collect();
                if !map.is_empty() {
                    let known: Vec<String> = map.iter().map(|(k, _)| k.clone()).collect();
                    argv = argv
                        .into_iter()
                        .map(|arg| {
                            crate::wsl::paths::rewrite_path_text(
                                &arg,
                                |p| {
                                    for (from, to) in &map {
                                        if p.eq_ignore_ascii_case(from) {
                                            return to.clone();
                                        }
                                    }
                                    crate::wsl::paths::win_to_wsl(p, "/mnt")
                                },
                                &known,
                            )
                        })
                        .collect();
                }
            }
            if let Some(tok) = req.get("confirmToken").and_then(Value::as_str)
                && !tok.is_empty()
                && !argv.iter().any(|a| a == "--confirm")
            {
                argv.push("--confirm".to_string());
                argv.push(tok.to_string());
            }
            let mut created_snapshots: Vec<(PathBuf, PathBuf)> = Vec::new();
            let mut repo_entries: Vec<crate::wsl::translate::RepoEntry> = Vec::new();
            let mut used_repos: Vec<(String, String)> = Vec::new();
            let mut primary_logical: Option<String> = None;
            let mut primary_snapshot: Option<PathBuf> = None;
            if let (Some(croot), Some(sdir), Some(repos)) = (
                clones.as_deref(),
                svc_dir.as_deref(),
                req.get("repos").and_then(Value::as_array),
            ) {
                for r in repos {
                    let (Some(name), Some(logical), Some(head), Some(snap_ref)) = (
                        r.get("name").and_then(Value::as_str),
                        r.get("logical").and_then(Value::as_str),
                        r.get("head").and_then(Value::as_str),
                        r.get("snapshot").and_then(Value::as_str),
                    ) else {
                        continue;
                    };
                    let Ok(physical) = crate::wsl::repos::clone_path(croot, name) else {
                        continue;
                    };
                    let short = snap_ref
                        .strip_prefix(crate::wsl::repos::SNAPSHOT_REF_PREFIX)
                        .unwrap_or(snap_ref)
                        .replace(['/', '\\'], "-");
                    let snap_dir = sdir.join("snapshots").join(&short);
                    if let Err(e) = crate::wsl::repos::build_snapshot(&physical, head, snap_ref, &snap_dir) {
                        let _ = emit.send(ExecFrame::err(&format!(
                            "swarm: could not check out WSL snapshot {short}: {e}"
                        )));
                        for (p, d) in &created_snapshots {
                            let _ = crate::wsl::repos::remove_snapshot(p, d);
                        }
                        return 1;
                    }
                    let main_top = r
                        .get("mainToplevel")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(logical);
                    if primary_logical.is_none() {
                        primary_logical = Some(main_top.to_string());
                        primary_snapshot = Some(snap_dir.clone());
                    }
                    used_repos.push((name.to_string(), main_top.to_string()));
                    repo_entries.push(crate::wsl::translate::RepoEntry {
                        logical: logical.to_string(),
                        requester: logical.to_string(),
                        physical: physical.to_string_lossy().into_owned(),
                        snapshot: Some(snap_dir.to_string_lossy().into_owned()),
                    });
                    created_snapshots.push((physical, snap_dir));
                }
            }
            let mut translator = (!repo_entries.is_empty()).then(|| {
                crate::wsl::translate::PathTranslator::new(repo_entries, None, Some("/mnt".to_string()))
            });
            let mut staged_manifest_dir: Option<PathBuf> = None;
            let mut service_confirm_key: Option<String> = None;
            let mut confirm_ref: Option<String> = None;
            if let (Some(tr), Some(sdir)) = (translator.as_mut(), svc_dir.as_deref())
                && matches!(cmd.as_str(), "run" | "validate")
            {
                let argv_snapshot = argv.clone();
                if let Some(arg) = argv.iter_mut().find(|a| !a.starts_with('-')) {
                    let mpath = Path::new(arg.as_str());
                    if mpath.is_file() {
                        service_confirm_key = compute_wsl_confirm_key(mpath, &argv_snapshot);
                        if let Some((dir, staged)) = stage_translated_manifest(mpath, sdir, tr) {
                            *arg = staged.to_string_lossy().into_owned();
                            staged_manifest_dir = Some(dir);
                            confirm_ref = caller_ref.as_ref().map(|(_, value)| value.clone());
                        }
                    }
                }
            }
            let cwd = req
                .get("cwd")
                .and_then(Value::as_str)
                .map(|raw| {
                    if let Some(tr) = translator.as_mut() {
                        PathBuf::from(tr.inbound_path(raw, true))
                    } else {
                        PathBuf::from(raw)
                    }
                })
                .filter(|p| p.exists())
                .or_else(|| primary_snapshot.clone())
                .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
            let mut env_pairs = Vec::new();
            const BLOCKED_ENV: &[&str] = &[
                "SWARM_HOME",
                "SWARM_CONFIG",
                "SWARM_CONFIRMED",
                "SWARM_CONFIRM_KEY",
                "SWARM_CONFIRM_REF",
                RECORD_ENV,
                "SWARM_LOGICAL_REPO",
                "SWARM_SNAPSHOT_DIR",
                HOST_CHECKED_ENV,
                "PATH",
                "LD_PRELOAD",
                "LD_LIBRARY_PATH",
            ];
            if let Some(obj) = req.get("env").and_then(Value::as_object) {
                for (k, v) in obj {
                    if BLOCKED_ENV.iter().any(|b| b.eq_ignore_ascii_case(k)) {
                        continue;
                    }
                    if let Some(s) = v.as_str() {
                        env_pairs.push((k.clone(), s.to_string()));
                    }
                }
            }
            env_pairs.push(("SWARM_HOME".to_string(), state.to_string_lossy().into_owned()));
            env_pairs.push((HOST_CHECKED_ENV.to_string(), "1".to_string()));
            if cmd == "run" {
                env_pairs.push((RECORD_ENV.to_string(), record_for(&used_repos).to_string()));
            }
            if let Some(ref key) = service_confirm_key {
                env_pairs.push(("SWARM_CONFIRM_KEY".to_string(), key.clone()));
            }
            if let Some(ref original) = confirm_ref {
                env_pairs.push(("SWARM_CONFIRM_REF".to_string(), original.clone()));
            }
            if let (Some(logical), Some(snap)) = (&primary_logical, &primary_snapshot) {
                env_pairs.push(("SWARM_LOGICAL_REPO".to_string(), logical.clone()));
                env_pairs.push((
                    "SWARM_SNAPSHOT_DIR".to_string(),
                    snap.to_string_lossy().into_owned(),
                ));
            }
            let mut temp_cfg: Option<PathBuf> = None;
            if let Some(win_cfg) = req.get("config").filter(|v| v.is_object()) {
                let home_str = std::env::var("HOME").unwrap_or_else(|_| "/root".to_string());
                if let Ok(derived) = crate::wsl::derived_config::derive_config(win_cfg, &home_str, "/mnt") {
                    let cfg_path = crate::fsx::unique_temp(&state.join("exec-cfg.json"));
                    if crate::wsl::derived_config::write_derived_config(&derived, &cfg_path).is_ok() {
                        env_pairs.push((
                            "SWARM_CONFIG".to_string(),
                            cfg_path.to_string_lossy().into_owned(),
                        ));
                        temp_cfg = Some(cfg_path);
                    }
                }
            }
            let (watched, named_dir) = watch_results_dir(emit.clone());
            let code =
                run_engine_in_copy(&effective_root, &cmd, &argv, &cwd, &env_pairs, watched, abort_rx)
                    .await;
            let named_dir = named_dir.await.ok().flatten();
            if hands_back(&cmd, &argv, code)
                && let Some(croot) = clones.as_deref()
                && let Some(dir) = if cmd == "run" {
                    named_dir
                } else {
                    argv.iter().find(|a| !a.starts_with('-')).map(PathBuf::from)
                }
            {
                match branch_transfers(&dir, croot) {
                    Ok(all) => {
                        for git in all {
                            let _ = emit.send(ExecFrame::Git { git });
                        }
                    }
                    Err(e) => {
                        let _ = emit.send(ExecFrame::err(format!("swarm: {e}")));
                    }
                }
            }
            if let Some(p) = temp_cfg {
                let _ = std::fs::remove_file(p);
            }
            if let Some(d) = staged_manifest_dir {
                let _ = std::fs::remove_dir_all(d);
            }
            for (p, d) in &created_snapshots {
                let _ = crate::wsl::repos::remove_snapshot(p, d);
            }
            code
        })
    })
}
