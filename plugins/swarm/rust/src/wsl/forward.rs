use serde_json::{Value, json};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::git::git;
use crate::markers::now_ms;
use crate::sha1;
use crate::ui;
use crate::wsl::client::register_clone;
use crate::wsl::repos::SNAPSHOT_REF_PREFIX;

fn is_win_path_arg(arg: &str) -> bool {
    let b = arg.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
        || arg.starts_with("\\\\")
}

pub fn build_wsl_forward_request(
    cmd: &str,
    rest: &[String],
    win_cwd: &str,
    cfg: &Value,
) -> Value {
    let wsl_cwd = crate::wsl::paths::win_to_wsl(win_cwd, "/mnt");
    let mut path_map: Vec<[String; 2]> = Vec::new();
    if !win_cwd.is_empty() && wsl_cwd != win_cwd {
        path_map.push([win_cwd.to_string(), wsl_cwd.clone()]);
    }
    for arg in rest {
        if is_win_path_arg(arg) {
            let mapped = crate::wsl::paths::win_to_wsl(arg, "/mnt");
            if mapped != *arg && !path_map.iter().any(|[from, _]| from.eq_ignore_ascii_case(arg)) {
                path_map.push([arg.clone(), mapped]);
            }
        }
    }
    let mut req = json!({
        "cmd": cmd,
        "argv": rest,
        "cwd": wsl_cwd,
        "config": cfg,
    });
    if !path_map.is_empty() {
        req["pathMap"] = json!(path_map);
    }
    req
}

pub fn should_skip_wsl_forward(cmd: &str, rest: &[String]) -> bool {
    matches!(cmd, "mcp" | "plugins") && rest.first().map(String::as_str) == Some("set")
}

pub fn named_run_dir(cmd: &str, rest: &[String], cwd: &Path) -> Option<PathBuf> {
    let raw = match cmd {
        "wait" | "prune" | "ask" => rest.iter().find(|a| !a.starts_with('-'))?,
        "run" => {
            let manifest_arg = rest.iter().find(|a| !a.starts_with('-'))?;
            let mpath = if Path::new(manifest_arg).is_absolute() {
                PathBuf::from(manifest_arg)
            } else {
                cwd.join(manifest_arg)
            };
            let doc = crate::fsx::read_json(&mpath)?;
            let dir = doc.get("resultsDir").and_then(Value::as_str)?;
            return Some(if Path::new(dir).is_absolute() {
                PathBuf::from(dir)
            } else {
                cwd.join(dir)
            });
        }
        _ => return None,
    };
    Some(if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        cwd.join(raw)
    })
}

pub fn try_wsl_forward(
    cmd: &str,
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Option<i32> {
    if !cfg!(windows) {
        return None;
    }
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if should_skip_wsl_forward(cmd, &rest) {
        return None;
    }
    let cfg_override = std::env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = crate::config::load(plugin_root, state_dir, cfg_override.as_deref()).ok()?;
    let settings = crate::config::wsl_settings(&cfg)?;
    let cwd_path = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let manifest_host = match crate::wsl::route::read_manifest_host(cmd, &rest, &cwd_path, state_dir) {
        Ok(h) => h,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    };
    let empty_env = std::collections::HashMap::new();
    match crate::wsl::route::should_forward(cmd, &cfg, "win32", &empty_env, manifest_host.as_deref()) {
        Ok(true) => {}
        Ok(false) => return None,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    }
    if let Some(abs) = named_run_dir(cmd, &rest, &cwd_path) {
        let aff = crate::wsl::route::affinity_for(&abs, manifest_host.as_deref());
        if let Some(refusal) = aff.refusal {
            ui::err(&format!("swarm: {refusal}"));
            return Some(1);
        }
        if aff.route == Some("local") {
            return None;
        }
    }
    crate::trace_impl("rust", &format!("wsl-forward:{cmd}"));
    let token = match crate::wsl::distro::read_token(state_dir, false) {
        Ok(Some(t)) if !t.is_empty() => t,
        Ok(_) => {
            ui::err("swarm: WSL service token missing — run `swarm service install`");
            return Some(1);
        }
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    };
    let base = crate::wsl::client::service_base_url(settings.port);
    let win_cwd = cwd_path.to_string_lossy().into_owned();
    let mut req = build_wsl_forward_request(cmd, &rest, &win_cwd, &cfg);
    let Ok(rt) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        ui::err("swarm: failed to start runtime for WSL forward");
        return Some(1);
    };
    let healthy = rt
        .block_on(crate::wsl::client::wait_for_health(
            &base,
            &token,
            std::time::Duration::from_secs(2),
        ))
        .is_ok();
    if !healthy {
        let mut start_cmd = Command::new("wsl.exe");
        start_cmd
            .args(["-d", &settings.distro, "--exec", "systemctl", "--user", "start", "swarm-service"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            start_cmd.creation_flags(crate::process::CREATE_NO_WINDOW);
        }
        let _ = start_cmd.status();
        if let Err(e) = rt.block_on(crate::wsl::client::wait_for_health(
            &base,
            &token,
            std::time::Duration::from_secs(crate::wsl::client::HEALTH_WAIT_SECS),
        )) {
            ui::err(&format!("swarm: {e}"));
            return Some(1);
        }
    }
    // Spawn wsl.exe directly with CREATE_NO_WINDOW (no cmd.exe /C start) BEFORE
    // push_repo_snapshot so WSL stays awake without opening a visible terminal window.
    let ka: Vec<OsString> = crate::wsl::client::keepalive_argv(&settings.distro)
        .into_iter()
        .map(OsString::from)
        .collect();
    let _ = crate::process::spawn_detached(std::ffi::OsStr::new("wsl.exe"), &ka, &[], None);
    if cmd == "run" {
        match rt.block_on(push_repo_snapshot(&cwd_path, &base, &token)) {
            Ok(Some(repo_entry)) => {
                req["repos"] = json!([repo_entry]);
            }
            Ok(None) => {}
            Err(e) => {
                ui::err(&format!("swarm: could not push WSL snapshot — {e}"));
                return Some(1);
            }
        }
    }
    let res = rt.block_on(crate::wsl::client::forward_exec_frames(
        &base,
        &token,
        &req,
        |s| {
            println!("{s}");
        },
        |s| {
            eprintln!("{s}");
        },
    ));
    match res {
        Ok((mut code, transfers)) => {
            for t in &transfers {
                let (fetched, failed) = fetch_run_branches(t, &base, &token);
                for (branch, sha) in fetched {
                    let short = &sha[..sha.len().min(12)];
                    ui::out(&format!("swarm: fetched {branch} ({short})"));
                }
                for (branch, reason) in &failed {
                    ui::err(&format!("swarm: could not fetch {branch}: {reason}"));
                }
                if !failed.is_empty() && code == 0 {
                    code = 1;
                }
            }
            Some(code)
        }
        Err(e) => {
            ui::err(&format!("swarm: WSL service forward failed: {e}"));
            Some(1)
        }
    }
}

pub fn clone_name_for(logical: &Path) -> String {
    let logical_s = logical.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    let raw = logical_s
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("repo");
    let clean: String = raw
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let stem = clean.trim_matches('-');
    let stem = if stem.is_empty() { "repo" } else { stem };
    let hash = &sha1::hex(logical_s.as_bytes())[..8];
    format!("{stem}-{hash}")
}

fn run_remote_git(cwd: &Path, token: &str, args: &[&str]) -> Result<(), String> {
    let header = format!("http.extraHeader=Authorization: Bearer {token}");
    let out = Command::new("git")
        .arg("-c")
        .arg(header)
        .args(args)
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("git spawn failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("git {} exited {}", args.join(" "), out.status)
        } else {
            stderr
        });
    }
    Ok(())
}

pub fn git_remote_url(base: &str, name: &str) -> String {
    format!("{}/git/{name}", base.trim_end_matches('/'))
}

/// Register the Windows repo with the WSL service and push its current HEAD snapshot.
pub async fn push_repo_snapshot(
    repo_dir: &Path,
    base: &str,
    token: &str,
) -> Result<Option<Value>, String> {
    let top = git(&["rev-parse", "--show-toplevel"], repo_dir);
    if top.status != Some(0) {
        return Ok(None);
    }
    let logical_str = top.stdout.trim().to_string();
    if logical_str.is_empty() {
        return Ok(None);
    }
    let logical_path = Path::new(&logical_str);
    let main_toplevel = crate::git::real_repo_toplevel(logical_path)
        .unwrap_or_else(|| logical_str.clone());
    let head_res = git(&["rev-parse", "HEAD"], logical_path);
    if head_res.status != Some(0) {
        return Ok(None);
    }
    let head = head_res.stdout.trim().to_string();
    if head.is_empty() {
        return Ok(None);
    }
    let name = clone_name_for(Path::new(&main_toplevel));
    register_clone(base, token, &name, &main_toplevel).await?;
    let snapshot = format!("{SNAPSHOT_REF_PREFIX}run-{}-{}", std::process::id(), now_ms());
    let url = git_remote_url(base, &name);
    let refspec = format!("{head}:{snapshot}");
    let logical_owned = logical_path.to_path_buf();
    let token_owned = token.to_string();
    let url_owned = url.clone();
    let refspec_owned = refspec.clone();
    tokio::task::spawn_blocking(move || {
        run_remote_git(
            &logical_owned,
            &token_owned,
            &[
                "push",
                "--no-verify",
                "--no-follow-tags",
                "--recurse-submodules=no",
                &url_owned,
                &refspec_owned,
            ],
        )
    })
    .await
    .map_err(|e| format!("git push task join failed: {e}"))??;
    Ok(Some(json!({
        "name": name,
        "logical": logical_str,
        "mainToplevel": main_toplevel,
        "head": head,
        "snapshot": snapshot,
    })))
}

/// Fetch completed run branches announced by an `ExecFrame::Git` frame back into the Windows repo.
pub fn fetch_run_branches(
    transfer: &Value,
    base: &str,
    token: &str,
) -> (Vec<(String, String)>, Vec<(String, String)>) {
    let mut fetched = Vec::new();
    let mut failed = Vec::new();
    let Some(repo) = transfer.get("repo").and_then(Value::as_str) else {
        return (fetched, failed);
    };
    let Some(logical) = transfer.get("logical").and_then(Value::as_str) else {
        return (fetched, failed);
    };
    let Some(branches) = transfer.get("branches").and_then(Value::as_array) else {
        return (fetched, failed);
    };
    let url = git_remote_url(base, repo);
    for item in branches {
        let Some(branch) = item.get("branch").and_then(Value::as_str) else {
            continue;
        };
        let sha = item.get("sha").and_then(Value::as_str).unwrap_or("").to_string();
        let refspec = format!("refs/heads/{branch}:refs/heads/{branch}");
        match run_remote_git(Path::new(logical), token, &["fetch", "--no-tags", &url, &refspec]) {
            Ok(()) => fetched.push((branch.to_string(), sha)),
            Err(reason) => failed.push((branch.to_string(), reason)),
        }
    }
    (fetched, failed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clone_name_is_deterministic_and_sanitized() {
        let a = clone_name_for(Path::new(r"C:\code\My Repo!"));
        let b = clone_name_for(Path::new(r"c:/code/my repo!"));
        assert_eq!(a, b);
        assert!(a.starts_with("my-repo-"));
        assert_eq!(
            git_remote_url("http://127.0.0.1:47123/v1/", &a),
            format!("http://127.0.0.1:47123/v1/git/{a}")
        );
    }
}
