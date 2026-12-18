use serde_json::{Map, Value};
use std::collections::HashSet;

/// Port of `namesEqual` (`src/leaf-mcp.mjs:7-9`).
pub fn names_equal(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// Port of `toolPrefixFor` (`src/leaf-mcp.mjs:13-17`).
pub fn tool_prefix_for(server: &str) -> String {
    if let Some(rest) = server.strip_prefix("plugin:") {
        if let Some((plugin, srv)) = rest.split_once(':') {
            if !plugin.is_empty() && !srv.is_empty() {
                return format!("mcp__plugin_{plugin}_{srv}");
            }
        }
    }
    format!("mcp__{server}")
}

pub fn strip_paren_args(tool: &str) -> &str {
    let trimmed = tool.trim();
    if trimmed.ends_with(')') {
        if let Some(open) = trimmed.find('(') {
            return trimmed[..open].trim();
        }
    }
    trimmed
}

/// Port of `toolUsesServer` (`src/leaf-mcp.mjs:21-25`).
pub fn tool_uses_server(tool: &str, server: &str) -> bool {
    let bare = strip_paren_args(tool);
    let prefix = tool_prefix_for(server);
    bare == prefix || bare.starts_with(&format!("{prefix}__"))
}

pub fn tool_list(allowed_tools: &str) -> Vec<&str> {
    allowed_tools
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect()
}

/// Port of `leafMcpOff` (`src/leaf-mcp.mjs:31-38`).
pub fn leaf_mcp_off(project: Option<&Value>, cfg: &Value, allowed_tools: &str) -> Vec<String> {
    let on: HashSet<&str> = project
        .and_then(|p| p.get("mcp"))
        .and_then(|m| m.get("on"))
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let tools = tool_list(allowed_tools);
    let mut off: Vec<String> = cfg
        .get("mcp")
        .and_then(|m| m.get("off"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|srv| {
                    !on.contains(srv) && !tools.iter().any(|tool| tool_uses_server(tool, srv))
                })
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    off.sort();
    off.dedup();
    off
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServerEntry {
    pub name: String,
    pub target: String,
    pub status: String,
}

/// Port of `parseMcpList` (`src/leaf-mcp.mjs:42-50`).
pub fn parse_mcp_list(text: &str) -> Vec<McpServerEntry> {
    let mut servers = Vec::new();
    for raw in text.lines() {
        let trimmed = raw.trim();
        let Some((name, rest)) = trimmed.split_once(": ") else {
            continue;
        };
        let Some((target, status)) = rest.rsplit_once(" - ") else {
            continue;
        };
        if name.is_empty() || target.is_empty() || status.is_empty() {
            continue;
        }
        servers.push(McpServerEntry {
            name: name.trim().to_string(),
            target: target.trim().to_string(),
            status: status.trim().to_string(),
        });
    }
    servers
}

/// Port of `cleanLeafConfig` (`src/leaf-mcp.mjs:56-82`).
pub fn clean_leaf_config(
    raw_cfg: &Value,
    key: &str,
    off: &[String],
    repos: &[(String, Vec<String>)],
) -> Value {
    let mut off_names: Vec<String> = off.to_vec();
    off_names.sort();
    off_names.dedup();

    let mut next = raw_cfg.as_object().cloned().unwrap_or_default();
    let on_for = |name: &str| -> Vec<String> {
        let mut out: Vec<String> = repos
            .iter()
            .find(|(r, _)| names_equal(r, name))
            .map(|(_, list)| {
                list.iter()
                    .filter(|s| off_names.contains(s))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        out.sort();
        out.dedup();
        out
    };

    let had_projects = next.contains_key("projects");
    let existing: Vec<Value> = next
        .get("projects")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut projects = Vec::new();
    for entry in &existing {
        let mut copy = entry.as_object().cloned().unwrap_or_default();
        let name = copy.get("name").and_then(Value::as_str).unwrap_or("");
        let on = on_for(name);
        if !on.is_empty() {
            let mut sub = copy
                .get(key)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            sub.insert(
                "on".to_string(),
                Value::Array(on.into_iter().map(Value::String).collect()),
            );
            copy.insert(key.to_string(), Value::Object(sub));
        } else {
            copy.remove(key);
        }
        if copy.len() > 1 {
            projects.push(Value::Object(copy));
        }
    }
    for (repo_name, _) in repos {
        let already = existing.iter().any(|e| {
            e.get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| names_equal(n, repo_name))
        });
        if already {
            continue;
        }
        let on = on_for(repo_name);
        if !on.is_empty() {
            let mut sub = Map::new();
            sub.insert(
                "on".to_string(),
                Value::Array(on.into_iter().map(Value::String).collect()),
            );
            let mut entry = Map::new();
            entry.insert("name".to_string(), Value::String(repo_name.clone()));
            entry.insert(key.to_string(), Value::Object(sub));
            projects.push(Value::Object(entry));
        }
    }

    if !projects.is_empty() || had_projects {
        next.insert("projects".to_string(), Value::Array(projects));
    } else {
        next.remove("projects");
    }
    if !off_names.is_empty() {
        let mut obj = Map::new();
        obj.insert(
            "off".to_string(),
            Value::Array(off_names.into_iter().map(Value::String).collect()),
        );
        next.insert(key.to_string(), Value::Object(obj));
    } else {
        next.remove(key);
    }
    Value::Object(next)
}
