#[allow(dead_code)]
mod aspects;
mod cli;
mod command;
#[allow(dead_code)]
mod config;
#[allow(dead_code)]
mod config_leaf_checks;
#[allow(dead_code)]
mod contracts;
#[allow(dead_code)]
mod cost_view;
#[allow(dead_code)]
mod discover;
#[allow(dead_code)]
mod discovery;
#[allow(dead_code)]
mod error;
#[allow(dead_code)]
mod flags;
#[allow(dead_code)]
mod fsx;
#[allow(dead_code)]
mod git;
#[allow(dead_code)]
mod grade_nudge;
mod hook;
#[allow(dead_code)]
mod host;
#[allow(dead_code)]
mod http;
#[allow(dead_code)]
mod jsonl;
#[allow(dead_code)]
mod leaf_ids;
#[allow(dead_code)]
mod markers;
#[allow(dead_code)]
mod net;
mod node;
mod paths;
#[allow(dead_code)]
mod port_complete;
#[allow(dead_code)]
mod port_nudge;
#[allow(dead_code)]
mod process;
#[allow(dead_code)]
mod providers;
#[allow(dead_code)]
mod prune;
#[allow(dead_code)]
mod prune_nudge;
#[allow(dead_code)]
mod registry;
#[allow(dead_code)]
mod results;
mod roots;
#[allow(dead_code)]
mod run_cost;
#[allow(dead_code)]
mod runlog;
#[allow(dead_code)]
mod scores;
#[allow(dead_code)]
mod serve;
#[allow(dead_code)]
mod sha1;
mod sha256;
#[allow(dead_code)]
mod statusline;
#[allow(dead_code)]
mod supersession;
#[allow(dead_code)]
mod text;
#[allow(dead_code)]
mod tokens;
#[allow(dead_code)]
mod tree_records;
#[allow(dead_code)]
mod ui;
#[allow(dead_code)]
mod usage;
#[allow(dead_code)]
mod waves;
#[allow(dead_code)]
mod wsl_record;

use std::env;
use std::ffi::OsString;
use std::io;
use std::path::PathBuf;
use std::process::{self as std_process, Command};

use hook::ctx::Ctx;
use hook::{Hook, Host, Posture};

pub(crate) const NODE_REQUIRED: &str = "Swarm requires Node 22 or later.";

enum Mode {
    Resolve(Vec<OsString>),
    ServeEval(String),
    StatuslineRender {
        args: Vec<String>,
        state: Option<OsString>,
    },
    Hook(Invocation),
    Cli {
        plugin_root: PathBuf,
        state_dir: PathBuf,
        args: Vec<OsString>,
    },
}

struct Invocation {
    plugin_root: PathBuf,
    state_dir: PathBuf,
    target: PathBuf,
    args: Vec<OsString>,
    hook: Option<Hook>,
}

impl Invocation {
    fn parse() -> Result<Mode, Box<dyn std::error::Error>> {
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

        if !hook_mode && args.next_if(|arg| arg == "resolve").is_some() {
            return Ok(Mode::Resolve(args.collect()));
        }
        if !hook_mode && args.next_if(|arg| arg == "serve-eval").is_some() {
            if env::var("SWARM_RUST_TEST").as_deref() != Ok("1") {
                return Err("serve-eval requires SWARM_RUST_TEST=1".into());
            }
            let op = args
                .next()
                .and_then(|s| s.into_string().ok())
                .ok_or("serve-eval requires an op name")?;
            return Ok(Mode::ServeEval(op));
        }

        if !hook_mode && args.peek().is_some_and(|arg| arg == "statusline") {
            let rest: Vec<OsString> = args.collect();
            if rest.get(1).is_some_and(|arg| arg == "render") {
                return Ok(Mode::StatuslineRender {
                    args: rest[2..]
                        .iter()
                        .map(|s| s.to_string_lossy().into_owned())
                        .collect(),
                    state,
                });
            }
            let plugin_root = paths::plugin_root(root)?;
            let state_dir = paths::state_dir(&plugin_root, state)?;
            return Ok(Mode::Cli {
                plugin_root,
                state_dir,
                args: rest,
            });
        }

        let plugin_root = paths::plugin_root(root)?;
        let state_dir = paths::state_dir(&plugin_root, state)?;

        if !hook_mode {
            return Ok(Mode::Cli {
                plugin_root,
                state_dir,
                args: args.collect(),
            });
        }

        let event = event
            .and_then(|s| s.into_string().ok())
            .filter(|s| !s.is_empty())
            .ok_or("expected --event <Event>")?;
        let host = match host.as_deref().and_then(|s| s.to_str()) {
            Some("claude" | "codex") => Host::Claude,
            Some("antigravity") => Host::Antigravity,
            Some("cursor") => Host::Cursor,
            _ => return Err("expected --host <claude|antigravity|cursor>".into()),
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

        Ok(Mode::Hook(Self {
            target: paths::normalize(&plugin_root.join(target))?,
            plugin_root,
            state_dir,
            args: args.collect(),
            hook: Some(Hook {
                event,
                host,
                posture,
            }),
        }))
    }

    fn run(self) -> io::Result<i32> {
        if let Some(ref hook) = self.hook {
            let ctx = Ctx::from_env(self.plugin_root.clone(), self.state_dir.clone());
            if let Some(res) = hook.try_native(&ctx, &self.target, &self.args) {
                return res;
            }
        }

        let state_env = paths::state_env(&self.state_dir);
        let Some(node) = node::resolve(&self.plugin_root, &self.state_dir, &state_env) else {
            if let Some(hook) = self.hook {
                return hook.missing_node();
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

fn is_resolver_argv0() -> bool {
    let Some(arg0) = env::args_os().next() else {
        return false;
    };
    PathBuf::from(arg0)
        .file_stem()
        .and_then(|s| s.to_str())
        .is_some_and(|stem| stem.eq_ignore_ascii_case("swarm-resolver"))
}

fn main() {
    if is_resolver_argv0() {
        std_process::exit(cli::resolve::run(env::args_os().skip(1).collect()));
    }
    let result = Invocation::parse().and_then(|mode| match mode {
        Mode::Resolve(args) => Ok(cli::resolve::run(args)),
        Mode::ServeEval(op) => Ok(serve::eval::run(&op)),
        Mode::StatuslineRender { args, state } => {
            Ok(cli::statusline::run_render_standalone(&args, state))
        }
        Mode::Hook(call) => Ok(call.run()?),
        Mode::Cli {
            plugin_root,
            state_dir,
            args,
        } => Ok(cli::run(args, plugin_root, state_dir)),
    });
    match result {
        Ok(code) => std_process::exit(code),
        Err(error) => {
            eprintln!("swarm: {error}");
            std_process::exit(1);
        }
    }
}
