use serde_json::Value;
use std::collections::{BTreeSet, HashSet};

use crate::leaf_mcp::leaf_mcp_off;
pub use crate::config_leaf_checks::is_swarm_plugin;

/// Port of `leafPluginsOff` (`src/leaf-plugins.mjs:6-9`).
pub fn leaf_plugins_off(project: Option<&Value>, cfg: &Value) -> Vec<String> {
    let on: HashSet<&str> = project
        .and_then(|p| p.get("plugins"))
        .and_then(|m| m.get("on"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut off: Vec<String> = cfg
        .get("plugins")
        .and_then(|p| p.get("off"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|id| !on.contains(id))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    off.sort();
    off.dedup();
    off
}

/// Port of `pluginName` (`src/leaf-plugins.mjs:12-16`).
pub fn plugin_name(id: &str) -> &str {
    match id.rfind('@') {
        Some(at) if at > 0 => &id[..at],
        _ => id,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginOverlap {
    pub repo: Option<String>,
    pub plugin: String,
    pub server: String,
}

/// Port of `pluginServerOverlaps` (`src/leaf-plugins.mjs:42-60`).
pub fn plugin_server_overlaps(cfg: &Value, roster: &[String]) -> Vec<PluginOverlap> {
    let projects: Vec<&Value> = cfg
        .get("projects")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .unwrap_or_default();

    let mut servers: BTreeSet<String> = roster.iter().cloned().collect();
    if let Some(arr) = cfg
        .get("mcp")
        .and_then(|m| m.get("off"))
        .and_then(Value::as_array)
    {
        for s in arr.iter().filter_map(Value::as_str) {
            servers.insert(s.to_string());
        }
    }
    for p in &projects {
        if let Some(arr) = p
            .get("mcp")
            .and_then(|m| m.get("on"))
            .and_then(Value::as_array)
        {
            for s in arr.iter().filter_map(Value::as_str) {
                servers.insert(s.to_string());
            }
        }
    }

    let mut scopes: Vec<Option<&Value>> = vec![None];
    scopes.extend(projects.into_iter().map(Some));

    let mut found = Vec::new();
    for scope in scopes {
        let mcp_off = leaf_mcp_off(scope, cfg, "");
        for plugin in leaf_plugins_off(scope, cfg) {
            let prefix = format!("plugin:{}:", plugin_name(&plugin));
            for server in &servers {
                if server.starts_with(&prefix) && !mcp_off.contains(server) {
                    found.push(PluginOverlap {
                        repo: scope
                            .and_then(|s| s.get("name"))
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        plugin: plugin.clone(),
                        server: server.clone(),
                    });
                }
            }
        }
    }
    found
}

/// Port of `overlapMessage` (`src/leaf-plugins.mjs:62-67`).
pub fn overlap_message(o: &PluginOverlap) -> String {
    let (where_str, give) = match &o.repo {
        None => ("every repo without its own setting".to_string(), String::new()),
        Some(r) => (format!("repo '{r}'"), format!(" (--repo {r}={})", o.plugin)),
    };
    format!(
        "plugin '{}' is off for {where_str} while its MCP server '{}' is on — give the plugin back to that repo{give}, or turn the server off (swarm mcp set --off …)",
        o.plugin, o.server
    )
}

/// Port of `pluginsReportLine` (`src/leaf-plugins.mjs:70-76`).
pub fn plugins_report_line(
    cfg: &Value,
    project: Option<&Value>,
    repo_name: &str,
    off: &[String],
) -> Option<String> {
    let machine_off: Vec<&str> = cfg
        .get("plugins")
        .and_then(|p| p.get("off"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if machine_off.is_empty() {
        return None;
    }
    let proj_on: Vec<&str> = project
        .and_then(|p| p.get("plugins"))
        .and_then(|m| m.get("on"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let repo_on: Vec<&str> = machine_off
        .iter()
        .copied()
        .filter(|id| !off.iter().any(|o| o == id) && proj_on.contains(id))
        .collect();
    let note = if repo_on.is_empty() {
        String::new()
    } else {
        format!(" ({repo_name} turns on {})", repo_on.join(", "))
    };
    let body = if off.is_empty() {
        "none".to_string()
    } else {
        off.join(", ")
    };
    Some(format!("leaf plugins: off {body}{note}"))
}
