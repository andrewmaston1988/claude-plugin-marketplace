use std::collections::HashMap;
use std::io;
use std::path::PathBuf;
use std::process::Stdio;

use tokio::process::{Child, Command};

#[derive(Debug, Clone, Default)]
pub struct AsyncSpawnOptions {
    pub cwd: Option<PathBuf>,
    pub env: HashMap<String, String>,
    pub stdin_piped: bool,
    pub process_group: bool,
}

pub struct AsyncSpawned {
    pub child: Child,
    pub pid: Option<u32>,
}

/// Async child-process launcher over `tokio::process::Command` with direct argv
/// passing (no `cmd.exe` shell re-parsing), `CREATE_NO_WINDOW` on Windows, and
/// optional POSIX process-group isolation (`process_group(0)`).
pub fn spawn_async(
    program: &str,
    args: &[String],
    opts: &AsyncSpawnOptions,
) -> io::Result<AsyncSpawned> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(if opts.stdin_piped {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(ref cwd) = opts.cwd {
        cmd.current_dir(cwd);
    }
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(crate::process::sync::CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        if opts.process_group {
            cmd.process_group(0);
        }
    }
    let child = cmd.spawn()?;
    let pid = child.id();
    Ok(AsyncSpawned { child, pid })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn async_spawn_preserves_embedded_quotes_and_shell_metacharacters() {
        // Real process test verifying no cmd.exe / shell re-parsing occurs on any OS
        // (including Windows, where `node -e` receives exact argv via CreateProcess).
        let payload = r#"hello "quoted" & | > %PATH% $HOME 'single' \tail\"#;
        let args = vec![
            "-e".to_string(),
            "process.stdout.write(process.argv[1])".to_string(),
            payload.to_string(),
        ];
        let spawned = spawn_async("node", &args, &AsyncSpawnOptions::default()).unwrap();
        let output = spawned.child.wait_with_output().await.unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout), payload);
    }
}
