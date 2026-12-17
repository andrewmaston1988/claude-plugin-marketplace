use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct ShellOutput {
    pub status: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<String>,
}

impl ShellOutput {
    pub fn stdout_lines(&self) -> impl Iterator<Item = &str> {
        self.stdout.lines().map(str::trim).filter(|s| !s.is_empty())
    }
}

pub fn run(program: &str, args: &[&str], cwd: Option<&Path>, timeout: Option<Duration>) -> ShellOutput {
    run_with_input(program, args, cwd, None, timeout)
}

pub fn run_with_input(
    program: &str,
    args: &[&str],
    cwd: Option<&Path>,
    input: Option<&str>,
    timeout: Option<Duration>,
) -> ShellOutput {
    let mut cmd = Command::new(program);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    exec_captured(cmd, input, timeout)
}

pub fn run_shell(command: &str, input: &str, cwd: &Path, timeout: Duration) -> ShellOutput {
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let comspec = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
        let mut c = Command::new(comspec);
        c.raw_arg(format!("/d /s /c \"{command}\""));
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(cwd);
    exec_captured(cmd, Some(input), Some(timeout))
}

fn exec_captured(mut cmd: Command, input: Option<&str>, timeout: Option<Duration>) -> ShellOutput {
    cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return ShellOutput {
                status: None,
                stdout: String::new(),
                stderr: String::new(),
                error: Some(io_error_code(&e)),
            };
        }
    };

    if let Some(text) = input {
        if let Some(mut stdin) = child.stdin.take() {
            let owned = text.as_bytes().to_vec();
            thread::spawn(move || {
                let _ = stdin.write_all(&owned);
            });
        }
    }

    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let out_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut p) = out_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });
    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut p) = err_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).into_owned()
    });

    let status = if let Some(limit) = timeout {
        wait_with_timeout(&mut child, limit)
    } else {
        child.wait().map(Some)
    };

    match status {
        Ok(Some(exit)) => ShellOutput {
            status: exit.code(),
            stdout: out_handle.join().unwrap_or_default(),
            stderr: err_handle.join().unwrap_or_default(),
            error: None,
        },
        Ok(None) => ShellOutput {
            status: None,
            stdout: String::new(),
            stderr: String::new(),
            error: Some("ETIMEDOUT".to_string()),
        },
        Err(e) => ShellOutput {
            status: None,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(io_error_code(&e)),
        },
    }
}

fn wait_with_timeout(
    child: &mut std::process::Child,
    limit: Duration,
) -> io::Result<Option<std::process::ExitStatus>> {
    let (tx, rx) = mpsc::channel::<()>();
    let start = std::time::Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(Some(status));
        }
        if start.elapsed() >= limit {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(None);
        }
        let step = Duration::from_millis(15).min(limit.saturating_sub(start.elapsed()));
        let _ = rx.recv_timeout(step);
        let _ = &tx;
    }
}

fn io_error_code(e: &io::Error) -> String {
    match e.kind() {
        io::ErrorKind::NotFound => "ENOENT".to_string(),
        io::ErrorKind::PermissionDenied => "EACCES".to_string(),
        io::ErrorKind::TimedOut => "ETIMEDOUT".to_string(),
        _ => e.to_string(),
    }
}
