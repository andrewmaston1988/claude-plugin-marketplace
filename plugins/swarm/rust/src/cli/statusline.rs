use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::json;

use crate::cli::usage;
use crate::error::Error;
use crate::flags::get_flag;
use crate::fsx;
use crate::markers::now_ms;
use crate::paths;
use crate::statusline::{self, SessionInfo};
use crate::ui;

const SHIM_NAME: &str = if cfg!(windows) {
    "statusline.exe"
} else {
    "statusline"
};

fn render_with_state_dir(state_dir: &Path) -> i32 {
    let now = env::var("SWARM_STATUSLINE_NOW_MS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or_else(now_ms);
    let session = SessionInfo::from_stdin();
    let line = statusline::render(state_dir, now, &session);
    ui::out(&line);
    0
}

pub fn run_render_standalone(rest: &[String], pre_state: Option<OsString>) -> i32 {
    let explicit = get_flag("state-dir", rest)
        .filter(|s| !s.is_empty())
        .map(OsString::from)
        .or_else(|| pre_state.filter(|s| !s.is_empty()));
    let state_dir = if let Some(raw) = explicit {
        let p = PathBuf::from(&raw);
        paths::normalize(&p).unwrap_or(p)
    } else if let Ok(root) = paths::plugin_root(None) {
        match paths::state_dir(&root, None) {
            Ok(d) => d,
            Err(_) => {
                ui::out("");
                return 0;
            }
        }
    } else if let Ok(home) = paths::home() {
        home.join(".swarm")
    } else {
        ui::out("");
        return 0;
    };
    render_with_state_dir(&state_dir)
}

fn run_render(rest: &[String], default_state_dir: &Path) -> i32 {
    let state_dir = match get_flag("state-dir", rest).filter(|s| !s.is_empty()) {
        Some(raw) => match paths::normalize(Path::new(raw)) {
            Ok(p) => p,
            Err(_) => PathBuf::from(raw),
        },
        None => default_state_dir.to_path_buf(),
    };
    render_with_state_dir(&state_dir)
}

fn run_install(state_dir: &Path) -> Result<i32, Error> {
    fs::create_dir_all(state_dir)?;
    let exe = env::current_exe()?;
    let shim = state_dir.join(SHIM_NAME);
    fsx::copy_binary_atomic(&exe, &shim)?;

    let shim_fwd = shim.to_string_lossy().replace('\\', "/");
    let root_fwd = state_dir.to_string_lossy().replace('\\', "/");
    let cmd = format!("\"{shim_fwd}\" statusline render --state-dir \"{root_fwd}\"");
    ui::out(&format!(
        "statusline: shim written to {} — it is a copy of the native launcher; re-run `swarm statusline install` after plugin updates to refresh it.",
        shim.display()
    ));
    ui::out("Add to ~/.claude/settings.json (edit the file in place; a symlinked settings.json must not be replaced):");
    let snippet = serde_json::to_string_pretty(&json!({
        "statusLine": {
            "type": "command",
            "command": cmd,
            "refreshInterval": 5
        }
    }))
    .unwrap_or_default();
    ui::out(&snippet);
    Ok(0)
}

pub fn run(argv: &[OsString], state_dir: &Path) -> Result<i32, Error> {
    let args: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    match args.first().map(String::as_str) {
        Some("render") => Ok(run_render(&args[1..], state_dir)),
        Some("install") => run_install(state_dir),
        _ => {
            usage::print_usage();
            Ok(1)
        }
    }
}
