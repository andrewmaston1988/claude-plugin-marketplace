use serde_json::json;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::config::runs_key_for;
use crate::error::Error;
use crate::flags::get_flag;
use crate::git::real_repo_toplevel;
use crate::ui;

/// Published results-root resolution for a repository (`swarm runs-dir [--repo <path>] [--json]`).
///
/// Honours `SWARM_HOME` / `--state-dir`, resolves linked worktrees to their main checkout
/// via `real_repo_toplevel`, encodes with `runs_key_for` (`\`, `/`, `:` -> `-`), and
/// returns both the primary `output/<project>` root and the legacy `runs/<project>` fallback
/// in `--json` mode.
pub fn run(argv: &[OsString], _plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let json_mode = rest.iter().any(|a| a == "--json");
    let repo_arg = get_flag("repo", &rest);
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let repo_path = match repo_arg {
        Some(p) => {
            let pb = PathBuf::from(p);
            if pb.is_absolute() { pb } else { cwd.join(pb) }
        }
        None => cwd,
    };

    let Some(toplevel) = real_repo_toplevel(&repo_path) else {
        return Err(Error::with_code(
            format!(
                "swarm: '{}' is not inside a git repository",
                repo_path.display()
            ),
            1,
        ));
    };

    let project = runs_key_for(&toplevel);
    let primary = state_dir.join("output").join(&project);
    let legacy = state_dir.join("runs").join(&project);
    let roots = [primary.clone(), legacy];

    if json_mode {
        let root_strs: Vec<String> = roots
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        ui::out(
            &serde_json::to_string(&json!({
                "project": project,
                "toplevel": toplevel,
                "dir": primary.to_string_lossy(),
                "roots": root_strs,
            }))
            .unwrap_or_default(),
        );
    } else {
        ui::out(&primary.to_string_lossy());
    }
    Ok(0)
}
