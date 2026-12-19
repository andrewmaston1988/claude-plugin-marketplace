use serde_json::Value;
use std::process::{Command, Stdio};

/// Split a command template into argv words (double quotes group, whitespace splits;
/// mirrors `src/notify.mjs:splitCommand`). Tokenizing BEFORE substituting run-derived
/// placeholders ensures untrusted values are passed as literal argv elements and never
/// parsed by a shell.
pub fn split_command(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut has_token = false;
    for ch in line.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                has_token = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if has_token {
                    out.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            c => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        out.push(cur);
    }
    out
}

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
        // CREATE_NO_WINDOW | DETACHED_PROCESS so the notifier survives parent exit cleanly
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let _ = cmd.spawn();
}
