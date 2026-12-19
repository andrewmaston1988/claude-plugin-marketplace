use serde_json::{Map, Value, json};
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::cli::mcp::{
    parse_mcp_list, parse_repo_flag, repo_candidates, run_claude_listing, split_names,
    update_user_config,
};
use crate::config::load as load_config;
use crate::error::Error;
use crate::flags::get_flags;
use crate::leaf_mcp::names_equal;
use crate::leaf_plugins::{is_swarm_plugin, overlap_message, plugin_server_overlaps};
use crate::ui;

#[derive(Debug, Clone)]
struct PluginRow {
    id: String,
    enabled: bool,
    status: String,
}

fn parse_plugin_list(text: &str) -> Vec<PluginRow> {
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let arr = val
        .as_array()
        .or_else(|| val.get("plugins").and_then(Value::as_array))
        .cloned()
        .unwrap_or_default();
    arr.into_iter()
        .filter_map(|item| {
            let id = item.get("id").and_then(Value::as_str)?.to_string();
            let enabled = item.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            Some(PluginRow {
                id,
                enabled,
                status: if enabled { "enabled" } else { "disabled" }.to_string(),
            })
        })
        .collect()
}

fn off_ids(cfg: &Value) -> Vec<String> {
    cfg.get("plugins")
        .and_then(|p| p.get("off"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn repo_on_ids(cfg: &Value, repo: &str) -> Vec<String> {
    cfg.get("projects")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|p| p.get("name").and_then(Value::as_str).is_some_and(|n| names_equal(n, repo)))
        })
        .and_then(|p| p.get("plugins"))
        .and_then(|m| m.get("on"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn cmd_list(tail: &[String], cfg: &Value, state_dir: &Path) -> Result<i32, Error> {
    let text = match run_claude_listing(cfg, &["plugin", "list", "--json"]) {
        Ok(t) => t,
        Err(reason) => {
            ui::err(&format!(
                "swarm plugins list: `claude plugin list --json` failed ({reason}) — run `claude plugin list` by hand; nothing was changed."
            ));
            return Ok(1);
        }
    };
    let off = off_ids(cfg);
    let mut plugins: Vec<PluginRow> = parse_plugin_list(&text)
        .into_iter()
        .filter(|p| !is_swarm_plugin(&p.id))
        .collect();
    for id in &off {
        if !plugins.iter().any(|p| p.id == *id) {
            plugins.push(PluginRow {
                id: id.clone(),
                enabled: false,
                status: "not installed".to_string(),
            });
        }
    }
    let repos = repo_candidates(cfg, state_dir);
    if tail.iter().any(|a| a == "--json") {
        let p_json: Vec<Value> = plugins
            .iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "enabled": p.enabled,
                    "status": p.status,
                    "off": off.contains(&p.id),
                })
            })
            .collect();
        let r_json: Vec<Value> = repos
            .iter()
            .map(|r| {
                json!({
                    "name": r.name,
                    "on": repo_on_ids(cfg, &r.name),
                    "lastRun": r.last_run_ms.map(crate::clock::ms_to_iso),
                })
            })
            .collect();
        ui::out(&crate::json::to_pretty_js(&json!({ "plugins": p_json, "repos": r_json })));
        return Ok(0);
    }

    let width = plugins
        .iter()
        .map(|p| p.id.len())
        .chain(repos.iter().map(|r| r.name.len()))
        .max()
        .unwrap_or(6)
        .max(6);
    ui::out(&format!(
        "plugins ({}) — leaves start every enabled one unless it is off:",
        plugins.len()
    ));
    for p in &plugins {
        let state = if off.contains(&p.id) { "off" } else { "on" };
        ui::out(&format!("  {:<width$}  {:<3}  {}", p.id, state, p.status));
    }
    if !repos.is_empty() {
        ui::out("repos leaves have run in, newest first, with the plugins they turn back on:");
        for r in &repos {
            let on = repo_on_ids(cfg, &r.name);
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
        ui::err(r#"swarm plugins set: needs --off <a@m,b@m> — pass --off "" to turn every plugin back on."#);
        return Ok(1);
    }
    let off = split_names(off_flags.last().unwrap());
    let mut repos = Vec::new();
    for raw in get_flags("repo", tail) {
        let Some((name, on)) = parse_repo_flag(raw) else {
            ui::err(&format!(
                "swarm plugins set: --repo wants <repo>=<plugins> — e.g. --repo \"rts-mobile=pipeline@market\"; got '{raw}'"
            ));
            return Ok(1);
        };
        repos.push((name, on));
    }
    for id in off.iter().chain(repos.iter().flat_map(|(_, on)| on.iter())) {
        if is_swarm_plugin(id) {
            ui::err(&format!(
                "swarm plugins set: '{id}' is the plugin that runs the leaf guard hooks (they key off SWARM_LEAF) — it cannot be turned off for leaves"
            ));
            return Ok(1);
        }
    }
    let installed_servers: Vec<String> = match run_claude_listing(cfg, &["mcp", "list"]) {
        Ok(t) => parse_mcp_list(&t).into_iter().map(|s| s.name).collect(),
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
            obj.remove("plugins");
        } else {
            obj.insert("plugins".to_string(), json!({ "off": off }));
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
                            m.remove("plugins");
                        } else {
                            m.insert("plugins".to_string(), json!({ "on": on }));
                        }
                    }
                } else if !on.is_empty() {
                    projs.push(json!({ "name": rname, "plugins": { "on": on } }));
                }
            }
            obj.insert("projects".to_string(), Value::Array(projs));
        }
        if let Some(clash) = plugin_server_overlaps(&next, &installed_servers).into_iter().next() {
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
    if let Some(p) = written.get("plugins") {
        shape.insert("plugins".to_string(), p.clone());
    }
    if let Some(p) = written.get("projects") {
        shape.insert("projects".to_string(), p.clone());
    }
    ui::out(&format!("config: {}", path.display()));
    ui::out(&crate::json::to_pretty_js(&Value::Object(shape)));
    Ok(0)
}

/// Native `swarm plugins list [--json]` and `swarm plugins set --off ...` (`scripts/cmd-plugins.mjs`).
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
            ui::err("swarm plugins: subcommands are `list [--json]` and `set --off <a@m,b@m> [--repo <repo>=<plugins>]…`");
            Ok(1)
        }
    }
}
