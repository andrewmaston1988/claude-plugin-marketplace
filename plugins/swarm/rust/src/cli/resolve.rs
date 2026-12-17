use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::host::{self, PLUGIN_KEY};
use crate::node;
use crate::paths;
use crate::sha256;
use crate::ui;

const LAUNCHER_EXE: &str = if cfg!(windows) { "swarm.exe" } else { "swarm" };

fn fail(why: &str, statusline_mode: bool) -> i32 {
    ui::err(&format!("swarm resolver: {why}"));
    if statusline_mode {
        ui::out("");
        0
    } else {
        1
    }
}

pub fn launcher_for(install_path: &Path) -> Option<PathBuf> {
    let local = install_path.join("bin").join(LAUNCHER_EXE);
    if local.exists() {
        return Some(local);
    }
    let state_root = paths::state_dir(install_path, None).ok()?;
    let key_path = paths::install_key_path(install_path)?;
    let key = sha256::prefix(key_path.as_bytes());
    let published = state_root.join("bin").join(key).join(LAUNCHER_EXE);
    published.exists().then_some(published)
}

pub fn run(argv: Vec<OsString>) -> i32 {
    let target_rel = argv.first().and_then(|s| s.to_str()).map(str::to_string);
    let pass_args = if argv.len() > 1 { &argv[1..] } else { &[] };
    let statusline_mode = target_rel.is_none();
    let rel = target_rel
        .as_deref()
        .unwrap_or("statusline/swarm-statusline.mjs");

    let home = match paths::home() {
        Ok(h) => h,
        Err(e) => return fail(&e.to_string(), statusline_mode),
    };
    let registry_override = env::var("SWARM_PLUGIN_REGISTRY").ok();
    let install_path = match host::resolve_installed(&home, registry_override.as_deref()) {
        Ok(p) => p,
        Err(why) => return fail(&why, statusline_mode),
    };

    let mut cmd = if !statusline_mode && rel == "bin/swarm.mjs" {
        if let Some(launcher) = launcher_for(&install_path) {
            let mut c = Command::new(launcher);
            c.arg("--plugin-root").arg(&install_path).args(pass_args);
            Some(c)
        } else {
            None
        }
    } else {
        None
    };

    if cmd.is_none() {
        let mut target = install_path.clone();
        for seg in rel.split('/') {
            if !seg.is_empty() {
                target.push(seg);
            }
        }
        if !target.exists() {
            return fail(
                &format!("{PLUGIN_KEY} has no {rel} — try /reload-plugins"),
                statusline_mode,
            );
        }
        let state_dir = match paths::state_dir(&install_path, None) {
            Ok(s) => s,
            Err(e) => return fail(&e.to_string(), statusline_mode),
        };
        let state_env = paths::state_env(&state_dir);
        let Some(node_bin) = node::resolve(&install_path, &state_dir, &state_env) else {
            return fail(crate::NODE_REQUIRED, statusline_mode);
        };
        let mut c = Command::new(node_bin);
        c.arg(target).args(pass_args);
        cmd = Some(c);
    }

    let mut child = cmd.unwrap();
    match child.status() {
        Ok(status) => match status.code() {
            Some(code) => code,
            None => {
                if !statusline_mode {
                    ui::err(&format!("swarm resolver: {rel} ended without an exit code"));
                }
                if statusline_mode { 0 } else { 1 }
            }
        },
        Err(e) => {
            if !statusline_mode {
                ui::err(&format!(
                    "swarm resolver: {rel} ended without an exit code ({e})"
                ));
            }
            if statusline_mode { 0 } else { 1 }
        }
    }
}
