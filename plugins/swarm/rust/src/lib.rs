#[allow(dead_code)]
pub mod ask;
#[allow(dead_code)]
pub mod aspects;
#[allow(dead_code)]
pub mod citations;
pub mod cli;
#[allow(dead_code)]
pub mod clock;
#[allow(dead_code)]
pub mod codex_write_preview;
pub mod command;
#[allow(dead_code)]
pub mod compact;
#[allow(dead_code)]
pub mod config;
#[allow(dead_code)]
pub mod config_leaf_checks;
#[allow(dead_code)]
pub mod contracts;
#[allow(dead_code)]
pub mod cost;
#[allow(dead_code)]
pub mod cost_view;
#[allow(dead_code)]
pub mod coverage;
#[allow(dead_code)]
pub mod digest;
#[allow(dead_code)]
pub mod discover;
#[allow(dead_code)]
pub mod discovery;
#[allow(dead_code)]
pub mod dispatch;
#[allow(dead_code)]
pub mod error;
#[allow(dead_code)]
pub mod estimate;
#[allow(dead_code)]
pub mod expr;
#[allow(dead_code)]
pub mod flags;
#[allow(dead_code)]
pub mod fsx;
#[allow(dead_code)]
pub mod git;
#[allow(dead_code)]
pub mod governance;
#[allow(dead_code)]
pub mod grade_nudge;
pub mod hook;
#[allow(dead_code)]
pub mod host;
#[allow(dead_code)]
pub mod http;
#[allow(dead_code)]
pub mod inline_steps;
#[allow(dead_code)]
pub mod invocation;
#[allow(dead_code)]
pub mod io;
#[allow(dead_code)]
pub mod json;
#[allow(dead_code)]
pub mod jsonl;
#[allow(dead_code)]
pub mod leaf_ids;
#[allow(dead_code)]
pub mod leaf_list;
#[allow(dead_code)]
pub mod leaf_mcp;
#[allow(dead_code)]
pub mod leaf_notices;
#[allow(dead_code)]
pub mod leaf_plugins;
#[allow(dead_code)]
pub mod leaf_records;
#[allow(dead_code)]
pub mod log_line_filter;
#[allow(dead_code)]
pub mod manifest;
#[allow(dead_code)]
pub mod markers;
#[allow(dead_code)]
pub mod md_to_html;
#[allow(dead_code)]
pub mod model_identity;
#[allow(dead_code)]
pub mod model_row;
#[allow(dead_code)]
pub mod models;
#[allow(dead_code)]
pub mod native_schema;
#[allow(dead_code)]
pub mod net;
pub mod node;
#[allow(dead_code)]
pub mod notify;
pub mod paths;
#[allow(dead_code)]
pub mod port_complete;
#[allow(dead_code)]
pub mod port_nudge;
#[allow(dead_code)]
pub mod process;
#[allow(dead_code)]
pub mod process_listing;
#[allow(dead_code)]
pub mod provider;
#[allow(dead_code)]
pub mod providers;
#[allow(dead_code)]
pub mod prune;
#[allow(dead_code)]
pub mod prune_nudge;
#[allow(dead_code)]
pub mod reap;
#[allow(dead_code)]
pub mod reclaim;
#[allow(dead_code)]
pub mod registry;
#[allow(dead_code)]
pub mod results;
#[allow(dead_code)]
pub mod resume_preview;
pub mod roots;
#[allow(dead_code)]
pub mod roster;
#[allow(dead_code)]
pub mod run_bases;
#[allow(dead_code)]
pub mod run_cost;
#[allow(dead_code)]
pub mod runlog;
#[allow(dead_code)]
pub mod runner;
#[allow(dead_code)]
pub mod scheduler;
#[allow(dead_code)]
pub mod schema;
#[allow(dead_code)]
pub mod scores;
#[allow(dead_code)]
pub mod seat_check;
#[allow(dead_code)]
pub mod seats;
#[allow(dead_code)]
pub mod serve;
#[allow(dead_code)]
pub mod sha1;
pub mod sha256;
#[allow(dead_code)]
pub mod stale_lock;
#[allow(dead_code)]
pub mod stream;
#[allow(dead_code)]
pub mod statusline;
#[allow(dead_code)]
pub mod supersession;
#[allow(dead_code)]
pub mod task_key;
#[allow(dead_code)]
pub mod temp_dir;
#[allow(dead_code)]
pub mod text;
#[allow(dead_code)]
pub mod tokens;
#[allow(dead_code)]
pub mod tree_records;
#[allow(dead_code)]
pub mod ui;
#[allow(dead_code)]
pub mod usage;
#[allow(dead_code)]
pub mod validated;
#[allow(dead_code)]
pub mod validate_plan;
#[allow(dead_code)]
pub mod validate_summary;
#[allow(dead_code)]
pub mod waves;
#[allow(dead_code)]
pub mod worktree;
#[allow(dead_code)]
pub mod wsl;
#[allow(dead_code)]
pub mod wsl_record;

use std::env;
use std::ffi::OsString;
use std::io as std_io;
use std::path::PathBuf;
use std::process::Command;

use hook::ctx::Ctx;
use hook::{Hook, Host, Posture};

pub const NODE_REQUIRED: &str = "Swarm requires Node 22 or later.";

/// Emit `swarm-impl: <side> <command>` to stderr when `SWARM_IMPL_TRACE=1`.
pub fn trace_impl(side: &str, command: &str) {
    if env::var("SWARM_IMPL_TRACE").as_deref() == Ok("1") {
        eprintln!("swarm-impl: {side} {command}");
    }
}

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

    fn run(self) -> std_io::Result<i32> {
        if let Some(ref hook) = self.hook {
            let ctx = Ctx::from_env(self.plugin_root.clone(), self.state_dir.clone());
            if let Some(res) = hook.try_native(&ctx, &self.target, &self.args) {
                trace_impl("rust", "hook");
                return res;
            }
        }

        trace_impl("node", "hook");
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
fn forward(mut command: Command) -> std_io::Result<i32> {
    use std::os::unix::process::CommandExt;
    Err(command.exec())
}

#[cfg(windows)]
fn forward(mut command: Command) -> std_io::Result<i32> {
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

pub fn run_main() -> i32 {
    if is_resolver_argv0() {
        return cli::resolve::run(env::args_os().skip(1).collect());
    }
    let result = Invocation::parse().and_then(|mode| match mode {
        Mode::Resolve(args) => Ok(cli::resolve::run(args)),
        Mode::ServeEval(op) => Ok(serve::eval::run(&op)),
        Mode::StatuslineRender { args, state } => {
            trace_impl("rust", "statusline");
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
        Ok(code) => code,
        Err(error) => {
            eprintln!("swarm: {error}");
            1
        }
    }
}
