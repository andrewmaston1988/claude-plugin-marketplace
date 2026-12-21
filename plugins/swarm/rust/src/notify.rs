use serde_json::Value;
use std::process::{Command, Stdio};

pub use crate::process::split_command;

/// Build the argv vector for `notifyCmd` without shell interpolation: split the template
/// first, then substitute `{status}`, `{digest}`, `{summary}` (and legacy `{title}`, `{body}`)
/// inside each argument word.
pub fn build_notify_argv(
    cmd_tpl: &str,
    status: &str,
    digest: &str,
    summary: &str,
    body: &str,
) -> Option<(String, Vec<String>)> {
    let words = split_command(cmd_tpl);
    let (program, rest) = words.split_first()?;
    let first_line = body.lines().next().unwrap_or("");
    let args = rest
        .iter()
        .map(|w| {
            w.replace("{status}", status)
                .replace("{digest}", digest)
                .replace("{summary}", summary)
                .replace("{title}", status)
                .replace("{body}", first_line)
        })
        .collect();
    Some((program.clone(), args))
}

/// Best-effort detached run-completion notification (`src/notify.mjs`).
/// Honors `config.notifyCmd` (`{status}`, `{digest}`, `{summary}`), passes values as
/// literal argv + `SWARM_NOTIFY_*` env vars (never through a shell), and spawns detached
/// without waiting so a slow notifier cannot delay completion.
pub fn notify_run_complete(cfg: &Value, status: &str, digest: &str, summary: &str, body: &str) {
    let Some(cmd_tpl) = cfg
        .get("notifyCmd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let Some((program, args)) = build_notify_argv(cmd_tpl, status, digest, summary, body) else {
        return;
    };
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env("SWARM_NOTIFY_STATUS", status)
        .env("SWARM_NOTIFY_DIGEST", digest)
        .env("SWARM_NOTIFY_SUMMARY", summary);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::process::CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let _ = cmd.spawn();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_notify_argv_substitutes_status_digest_and_summary() {
        let (_cmd, argv) = build_notify_argv(
            "notify --status {status} --digest {digest} --summary {summary}",
            "ok",
            "/tmp/d.md",
            "/tmp/s.json",
            "done",
        )
        .expect("notify argv");
        assert!(argv.iter().any(|a| a.contains("ok")));
        assert!(argv.iter().any(|a| a.contains("/tmp/d.md")));
        assert!(argv.iter().any(|a| a.contains("/tmp/s.json")));
    }

    #[test]
    fn build_notify_argv_returns_none_for_blank_command() {
        assert!(build_notify_argv("   ", "ok", "", "", "").is_none());
    }
}
