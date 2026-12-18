use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::path::Path;

use crate::error::Error;
use crate::ui;
use crate::validate_plan::validate_plan;
use crate::validated::{confirm_line, issue_token, validation_key};

/// Native `swarm run <ref> [--args …] [--resolved]` preview (without `--confirm`).
pub fn run_preview(
    argv: &[OsString],
    plugin_root: &Path,
    state_dir: &Path,
) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if rest.is_empty() {
        crate::cli::usage::print_usage();
        return Ok(1);
    }
    let cwd = env::current_dir()?;
    let env_map: HashMap<String, String> = env::vars().collect();

    let validated = match validate_plan(&rest, plugin_root, state_dir, &cwd, &env_map, false) {
        Ok(v) => v,
        Err(msg) => {
            ui::err(&msg);
            return Ok(1);
        }
    };
    if validated.code != 0 {
        return Ok(validated.code);
    }

    let args_val = validated
        .args
        .as_ref()
        .map(|m| serde_json::Value::Object(m.clone()));
    let key = match env_map
        .get("SWARM_CONFIRM_KEY")
        .filter(|s| !s.is_empty())
        .cloned()
    {
        Some(k) => k,
        None => validation_key(&validated.manifest_files, args_val.as_ref())?,
    };
    let token = issue_token(state_dir, &key)?;
    ui::out(&confirm_line(&rest[0], args_val.as_ref(), &token));
    Ok(0)
}
