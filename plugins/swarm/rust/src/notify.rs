use serde_json::Value;
use std::time::Duration;

use crate::process;

/// Best-effort run-completion notification (`src/notify.mjs`).
/// Honors `config.notifyCmd` (substituting `{status}`, `{title}`, `{body}`) and never blocks
/// or fails run completion.
pub fn notify_run_complete(cfg: &Value, status: &str, body: &str) {
    let Some(cmd_tpl) = cfg
        .get("notifyCmd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let clean_status = status.replace(['"', '\'', '`', '$', '\r', '\n'], " ");
    let cmd = cmd_tpl
        .replace("{status}", &clean_status)
        .replace("{title}", &clean_status)
        .replace("{body}", &body.lines().next().unwrap_or("").replace(['"', '\'', '`', '$'], " "));
    if cfg!(windows) {
        let _ = process::run("cmd", &["/C", &cmd], None, Some(Duration::from_secs(5)));
    } else {
        let _ = process::run("sh", &["-c", &cmd], None, Some(Duration::from_secs(5)));
    }
}
