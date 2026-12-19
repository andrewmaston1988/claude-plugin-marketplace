use serde_json::Value;

/// Best-effort run-completion notification (`src/notify.mjs`).
/// Never throws or blocks run completion.
pub fn notify_run_complete(cfg: &Value, title: &str, body: &str) {
    let enabled = cfg
        .get("notify")
        .and_then(|n| n.get("enabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !enabled {
        return;
    }
    let _ = (title, body);
}
