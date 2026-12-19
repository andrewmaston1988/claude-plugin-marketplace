use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::process::{self, ShellOutput};

/// POSIX single-quoted word (`src/wsl/distro.mjs:shq`).
pub fn shq(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

/// Last non-empty line of command output regardless of line endings.
pub fn last_line(text: &str) -> String {
    text.trim()
        .lines()
        .next_back()
        .unwrap_or("")
        .trim()
        .to_string()
}

/// Run `script` in a bash login shell inside `distro` via `wsl.exe`.
pub fn run_in_distro(distro: &str, script: &str, timeout: Option<Duration>) -> ShellOutput {
    process::run(
        "wsl.exe",
        &["-d", distro, "--exec", "bash", "-lc", script],
        None,
        timeout,
    )
}

pub fn token_path(home: &Path) -> PathBuf {
    home.join("wsl-token")
}

/// Read the trimmed shared bearer token from `<home>/wsl-token`.
pub fn read_token(home: &Path, missing_ok: bool) -> Result<Option<String>, String> {
    let file = token_path(home);
    match fs::read_to_string(&file) {
        Ok(raw) => Ok(Some(raw.trim().to_string())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if missing_ok {
                Ok(None)
            } else {
                Err(format!(
                    "swarm: no WSL token at {} — run swarm service install",
                    file.display()
                ))
            }
        }
        Err(e) => Err(format!("read {}: {e}", file.display())),
    }
}
