mod hook;
mod node;
mod paths;
mod sha256;

use std::env;
use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
use std::process::{self, Command};

use hook::{Hook, Host, Posture};

const NODE_REQUIRED: &str = "Swarm requires Node 22 or later.";

struct Invocation {
    plugin_root: PathBuf,
    state_dir: PathBuf,
    target: PathBuf,
    args: Vec<OsString>,
    hook: Option<Hook>,
}

impl Invocation {
    fn parse() -> Result<Self, Box<dyn std::error::Error>> {
        let mut args = env::args_os().skip(1).peekable();
        let mut root = None;
        let mut state = None;
        let mut hook_mode = args.next_if(|arg| arg == "hook").is_some();
        let (mut event, mut host, mut posture) = (None, None, None);

        loop {
            if !hook_mode && args.next_if(|arg| arg == "hook").is_some() {
                hook_mode = true;
            }
            let slot = match args.peek().and_then(|arg| arg.to_str()) {
                Some("--plugin-root") => &mut root,
                Some("--state-dir") => &mut state,
                Some("--event") if hook_mode => &mut event,
                Some("--host") if hook_mode => &mut host,
                Some("--on-missing-node") if hook_mode => &mut posture,
                _ => break,
            };
            let flag = args.next().unwrap();
            *slot = Some(
                args.next()
                    .ok_or_else(|| format!("{} needs a value", flag.to_string_lossy()))?,
            );
        }

        let (target, hook) = if hook_mode {
            let event = event
                .and_then(|s| s.into_string().ok())
                .filter(|s| !s.is_empty())
                .ok_or("expected --event <Event>")?;
            let host = match host.as_deref().and_then(|s| s.to_str()) {
                Some("claude" | "codex") => Host::Claude,
                Some("antigravity") => Host::Antigravity,
                _ => return Err("expected --host <claude|antigravity>".into()),
            };
            let posture = match posture.as_deref().and_then(|s| s.to_str()) {
                Some("allow") => Posture::Allow,
                Some("deny") => Posture::Deny,
                _ => return Err("expected --on-missing-node <deny|allow>".into()),
            };
            let target = PathBuf::from(
                args.next()
                    .ok_or("expected a plugin-root-relative hook target")?,
            );
            if target.as_os_str().is_empty() || !paths::is_plugin_relative(&target) {
                return Err("expected a plugin-root-relative hook target".into());
            }
            (
                target,
                Some(Hook {
                    event,
                    host,
                    posture,
                }),
            )
        } else {
            (PathBuf::from("scripts/swarm.mjs"), None)
        };

        let plugin_root = paths::plugin_root(root)?;
        let state_dir = paths::state_dir(&plugin_root, state)?;
        Ok(Self {
            target: paths::normalize(&plugin_root.join(target))?,
            plugin_root,
            state_dir,
            args: args.collect(),
            hook,
        })
    }

    fn run(self) -> io::Result<i32> {
        let state_env = paths::state_env(&self.state_dir);
        let Some(node) = node::resolve(&self.plugin_root, &self.state_dir, &state_env) else {
            if let Some(hook) = self.hook {
                hook.missing_node()?;
                return Ok(0);
            }
            eprintln!("{NODE_REQUIRED}");
            return Ok(1);
        };

        let mut command = Command::new(node);
        command
            .arg(self.target)
            .args(self.args)
            .env("SWARM_HOME", state_env);
        if self.hook.is_some_and(|hook| hook.host == Host::Antigravity) {
            command.current_dir(self.plugin_root);
        }
        forward(command)
    }
}

#[cfg(unix)]
fn forward(mut command: Command) -> io::Result<i32> {
    use std::os::unix::process::CommandExt;
    Err(command.exec())
}

#[cfg(windows)]
fn forward(mut command: Command) -> io::Result<i32> {
    Ok(command.status()?.code().unwrap_or(1))
}

fn main() {
    let result = Invocation::parse().and_then(|call| Ok(call.run()?));
    match result {
        Ok(code) => process::exit(code),
        Err(error) => {
            eprintln!("swarm: {error}");
            process::exit(1);
        }
    }
}
