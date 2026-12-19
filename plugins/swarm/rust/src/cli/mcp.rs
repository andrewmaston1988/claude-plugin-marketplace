use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::config::{load as load_config, runs_key_for};
use crate::error::Error;
use crate::flags::get_flags;
use crate::fsx;
use crate::leaf_mcp::names_equal;
use crate::leaf_plugins::{overlap_message, plugin_server_overlaps};
use crate::process;
use crate::ui;

const MAX_REPOS: usize = 16;
const LIST_TIMEOUT_MS: u64 = 60_000;

#[derive(Debug, Clone)]
pub struct McpServer {
    pub name: String,
    pub target: String,
    pub status: String,
}

#[derive(Debug, Clone)]
pub struct RepoCandidate {
    pub name: String,
    pub last_run_ms: Option<i64>,
}

pub fn split_names(text: &str) -> Vec<String> {
    text.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

pub fn parse_repo_flag(raw: &str) -> Option<(String, Vec<String>)> {
    let (name, rest) = raw.split_once('=')?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    Some((name.to_string(), split_names(rest)))
}

/// Parse `claude mcp list` output into `(name, target, status)` rows (`src/leaf-mcp.mjs:parseMcpList`).
pub fn parse_mcp_list(text: &str) -> Vec<McpServer> {
    let mut out = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with("Checking ") {
            continue;
        }
        let Some((name, rest)) = trimmed.split_once(':') else {
            continue;
        };
        let name = name.trim();
        if name.is_empty() || name.contains(' ') {
            continue;
        }
        let (target, status) = match rest.rsplit_once(" - ") {
            Some((t, s)) => (t.trim().to_string(), s.trim().to_string()),
            None => (rest.trim().to_string(), String::new()),
        };
        out.push(McpServer {
            name: name.to_string(),
            target,
            status,
        });
    }
    out
}

pub fn run_claude_listing(cfg: &Value, args: &[&str]) -> Result<String, String> {
    let claude = cfg
        .get("claudePath")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("claude");
    let mut argv = vec![claude.to_string()];
    argv.extend(args.iter().map(|s| (*s).to_string()));
    let sp = process::to_spawnable(&argv, "node", None)?;
    let arg_refs: Vec<&str> = sp.args.iter().map(String::as_str).collect();
    let res = process::run(&sp.cmd, &arg_refs, None, Some(Duration::from_millis(LIST_TIMEOUT_MS)));
    if let Some(err) = res.error {
        return Err(err);
    }
    if res.status != Some(0) {
        let detail = res.stderr.trim();
        return Err(if detail.is_empty() {
            format!("exit {:?}", res.status)
        } else {
            format!("exit {:?}: {detail}", res.status)
        });
    }
    Ok(res.stdout)
}

fn newest_run_in(runs_root: &Path, key: &str) -> Option<i64> {
    let entries = fs::read_dir(runs_root.join(key)).ok()?;
    let mut newest: i64 = 0;
    for ent in entries.flatten() {
        if let Some(m) = fsx::mtime_ms(&ent.path()) {
            newest = newest.max(m);
        }
    }
    (newest > 0).then_some(newest)
}

pub fn repo_candidates(cfg: &Value, state_dir: &Path) -> Vec<RepoCandidate> {
    let runs_roots = [state_dir.join("output"), state_dir.join("runs")];
    let projects: Vec<&Value> = cfg
        .get("projects")
        .and_then(Value::as_array)
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    let mut by_name: HashMap<String, RepoCandidate> = HashMap::new();
    if let Some(roots) = cfg.get("allowedRoots").and_then(Value::as_array) {
        for root in roots.iter().filter_map(Value::as_str) {
            let Ok(entries) = fs::read_dir(root) else {
                continue;
            };
            for ent in entries.flatten() {
                let p = ent.path();
                if !p.is_dir() || !p.join(".git").exists() {
                    continue;
                }
                let Some(name) = ent.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                let key = runs_key_for(&p.to_string_lossy());
                let newest = runs_roots
                    .iter()
                    .filter_map(|r| newest_run_in(r, &key))
                    .max();
                if newest.is_some() {
                    by_name.insert(
                        name.clone(),
                        RepoCandidate {
                            name,
                            last_run_ms: newest,
                        },
                    );
                }
            }
        }
    }
    let mut run_repos: Vec<RepoCandidate> = by_name.into_values().collect();
    run_repos.sort_by(|a, b| {
        b.last_run_ms
            .unwrap_or(0)
            .cmp(&a.last_run_ms.unwrap_or(0))
            .then_with(|| a.name.cmp(&b.name))
    });
    let mut picked: Vec<RepoCandidate> = run_repos
        .iter()
        .take(MAX_REPOS.saturating_sub(projects.len()))
        .cloned()
        .collect();
    for p in projects {
        let Some(name) = p.get("name").and_then(Value::as_str) else {
            continue;
        };
        if picked.iter().any(|r| names_equal(&r.name, name)) {
            continue;
        }
        let ran = run_repos
            .iter()
            .find(|r| names_equal(&r.name, name))
            .and_then(|r| r.last_run_ms);
        picked.push(RepoCandidate {
            name: name.to_string(),
            last_run_ms: ran,
        });
    }
    picked
}

pub fn update_user_config<F>(state_dir: &Path, mutate: F) -> Result<(PathBuf, Value), String>
where
    F: FnOnce(Value) -> Result<Value, String>,
{
    let cfg_path = env::var_os("SWARM_CONFIG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("config.json"));
    let cur: Value = if cfg_path.exists() {
        let raw = fs::read_to_string(&cfg_path).map_err(|e| format!("read config: {e}"))?;
        serde_json::from_str(&raw).map_err(|e| format!("parse config: {e}"))?
    } else {
        Value::Object(Map::new())
    };
    let next = mutate(cur)?;
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir config: {e}"))?;
    }
    fsx::write_text_atomic(&cfg_path, &crate::json::to_pretty_js(&next))
        .map_err(|e| format!("write config: {e}"))?;
    Ok((cfg_path, next))
}

fn off_names(cfg: &Value) -> Vec<String> {
    cfg.get("mcp")
        .and_then(|m| m.get("off"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn repo_on_names(cfg: &Value, repo: &str) -> Vec<String> {
    cfg.get("projects")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|p| p.get("name").and_then(Value::as_str).is_some_and(|n| names_equal(n, repo)))
        })
        .and_then(|p| p.get("mcp"))
        .and_then(|m| m.get("on"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn cmd_list(tail: &[String], cfg: &Value, state_dir: &Path) -> Result<i32, Error> {
    let text = match run_claude_listing(cfg, &["mcp", "list"]) {
        Ok(t) => t,
        Err(reason) => {
            ui::err(&format!(
                "swarm mcp list: `claude mcp list` failed ({reason}) — run `claude mcp list` by hand; nothing was changed."
            ));
            return Ok(1);
        }
    };
    let off = off_names(cfg);
    let projects = cfg.get("projects").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut servers = parse_mcp_list(&text);
    for name in &off {
        if !servers.iter().any(|s| s.name == *name) {
            servers.push(McpServer {
                name: name.clone(),
                target: String::new(),
                status: "not listed".to_string(),
            });
        }
    }
    let repos = repo_candidates(cfg, state_dir);
    if tail.iter().any(|a| a == "--json") {
        let srv_json: Vec<Value> = servers
            .iter()
            .map(|s| {
                let on_for: Vec<String> = projects
                    .iter()
                    .filter(|p| {
                        p.get("mcp")
                            .and_then(|m| m.get("on"))
                            .and_then(Value::as_array)
                            .is_some_and(|a| a.iter().any(|v| v.as_str() == Some(s.name.as_str())))
                    })
                    .filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string))
                    .collect();
                json!({
                    "name": s.name,
                    "target": s.target,
                    "status": s.status,
                    "off": off.contains(&s.name),
                    "onFor": on_for,
                })
            })
            .collect();
        let repo_json: Vec<Value> = repos
            .iter()
            .map(|r| {
                json!({
                    "name": r.name,
                    "on": repo_on_names(cfg, &r.name),
                    "lastRun": r.last_run_ms.map(crate::clock::ms_to_iso),
                })
            })
            .collect();
        ui::out(&crate::json::to_pretty_js(&json!({ "servers": srv_json, "repos": repo_json })));
        return Ok(0);
    }

    let width = servers
        .iter()
        .map(|s| s.name.len())
        .chain(repos.iter().map(|r| r.name.len()))
        .max()
        .unwrap_or(6)
        .max(6);
    ui::out(&format!(
        "MCP servers ({}) — leaves start every one unless it is off:",
        servers.len()
    ));
    for s in &servers {
        let state = if off.contains(&s.name) { "off" } else { "on" };
        ui::out(&format!("  {:<width$}  {:<3}  {}  {}", s.name, state, s.status, s.target));
    }
    if !repos.is_empty() {
        ui::out("repos leaves have run in, newest first, with the servers they turn back on:");
        for r in &repos {
            let on = repo_on_names(cfg, &r.name);
            let cell = if on.is_empty() {
                "defaults only".to_string()
            } else {
                on.join(", ")
            };
            ui::out(&format!("  {:<width$}  {cell}", r.name));
        }
    }
    Ok(0)
}

fn cmd_set(tail: &[String], cfg: &Value, state_dir: &Path) -> Result<i32, Error> {
    let off_flags = get_flags("off", tail);
    if off_flags.is_empty() {
        ui::err(r#"swarm mcp set: needs --off <a,b> — pass --off "" to turn every server back on."#);
        return Ok(1);
    }
    let off = split_names(off_flags.last().unwrap());
    let mut repos = Vec::new();
    for raw in get_flags("repo", tail) {
        let Some((name, on)) = parse_repo_flag(raw) else {
            ui::err(&format!(
                "swarm mcp set: --repo wants <repo>=<servers> — e.g. --repo \"rts-mobile=blender\"; got '{raw}'"
            ));
            return Ok(1);
        };
        repos.push((name, on));
    }
    let listed = run_claude_listing(cfg, &["mcp", "list"]);
    let installed: Vec<String> = match &listed {
        Ok(t) => parse_mcp_list(t).into_iter().map(|s| s.name).collect(),
        Err(reason) => {
            ui::err(&format!(
                "swarm: overlap check ran against config only — the claude mcp list failed ({reason})"
            ));
            Vec::new()
        }
    };
    let (path, written) = match update_user_config(state_dir, |mut next| {
        if !next.is_object() {
            next = Value::Object(Map::new());
        }
        let obj = next.as_object_mut().unwrap();
        if off.is_empty() {
            obj.remove("mcp");
        } else {
            obj.insert("mcp".to_string(), json!({ "off": off }));
        }
        if !repos.is_empty() {
            let mut projs = obj
                .get("projects")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            for (rname, on) in &repos {
                if let Some(existing) = projs.iter_mut().find(|p| {
                    p.get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|n| names_equal(n, rname))
                }) {
                    if let Some(m) = existing.as_object_mut() {
                        if on.is_empty() {
                            m.remove("mcp");
                        } else {
                            m.insert("mcp".to_string(), json!({ "on": on }));
                        }
                    }
                } else if !on.is_empty() {
                    projs.push(json!({ "name": rname, "mcp": { "on": on } }));
                }
            }
            obj.insert("projects".to_string(), Value::Array(projs));
        }
        if let Some(clash) = plugin_server_overlaps(&next, &installed).into_iter().next() {
            return Err(overlap_message(&clash));
        }
        Ok(next)
    }) {
        Ok(w) => w,
        Err(e) => {
            ui::err(&format!("swarm: {e}"));
            return Ok(1);
        }
    };
    let mut shape = Map::new();
    if let Some(m) = written.get("mcp") {
        shape.insert("mcp".to_string(), m.clone());
    }
    if let Some(p) = written.get("projects") {
        shape.insert("projects".to_string(), p.clone());
    }
    ui::out(&format!("config: {}", path.display()));
    ui::out(&crate::json::to_pretty_js(&Value::Object(shape)));
    Ok(0)
}

/// Native `swarm mcp list [--json]` and `swarm mcp set --off ...` (`scripts/cmd-mcp.mjs`).
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| json!({}));
    match rest.first().map(String::as_str) {
        Some("list") => cmd_list(&rest[1..], &cfg, state_dir),
        Some("set") => cmd_set(&rest[1..], &cfg, state_dir),
        _ => {
            ui::err("swarm mcp: subcommands are `list [--json]` and `set --off <a,b> [--repo <repo>=<servers>]…`");
            Ok(1)
        }
    }
}
