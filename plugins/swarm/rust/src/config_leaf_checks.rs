use serde_json::Value;
use std::collections::HashSet;

pub const PLUGINS_OFF_EXAMPLE: &str = r#""plugins": {"off": ["superpowers@claude-plugins-official"]}"#;
const PROJECTS_EXAMPLE: &str = r#""projects": [{"name": "myrepo", "hooks": {"preToolUse": "cmd"}}]"#;
const PROJECT_MCP_EXAMPLE: &str = r#"{"name": "rts-mobile", "mcp": {"on": ["blender"]}}"#;
const PROJECT_PLUGINS_EXAMPLE: &str = r#"{"name": "rts-mobile", "plugins": {"on": ["superpowers@claude-plugins-official"]}}"#;

pub fn plugin_name(id: &str) -> &str {
    match id.rfind('@') {
        Some(at) if at > 0 => &id[..at],
        _ => id,
    }
}

pub fn is_swarm_plugin(id: &str) -> bool {
    plugin_name(id) == "swarm"
}

pub fn validate_projects(projects: &Value) -> Result<(), String> {
    let Some(arr) = projects.as_array() else {
        return Err(format!(
            "projects must be an array — e.g. {PROJECTS_EXAMPLE} in ~/.swarm/config.json"
        ));
    };
    let mut seen = HashSet::new();
    for (i, p) in arr.iter().enumerate() {
        let name = p
            .as_object()
            .and_then(|o| o.get("name"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let Some(name) = name else {
            return Err(format!(
                "projects[{i}].name must be a non-empty string — e.g. {PROJECTS_EXAMPLE}"
            ));
        };
        if !seen.insert(name.to_string()) {
            return Err(format!(
                "projects[{i}].name '{name}' is a duplicate — project names must be unique"
            ));
        }
        let obj = p.as_object().unwrap();
        let has_hooks = obj.contains_key("hooks") && !obj["hooks"].is_null();
        let has_mcp = obj.contains_key("mcp") && !obj["mcp"].is_null();
        let has_plugins = obj.contains_key("plugins") && !obj["plugins"].is_null();
        if !has_hooks && !has_mcp && !has_plugins {
            return Err(format!(
                "projects[{i}] '{name}' sets neither hooks, mcp nor plugins — e.g. {PROJECT_MCP_EXAMPLE} in ~/.swarm/config.json"
            ));
        }
        if let Some(hooks) = obj.get("hooks") {
            let Some(hobj) = hooks.as_object() else {
                return Err(format!(
                    "projects[{i}].hooks must be an object — e.g. {PROJECTS_EXAMPLE}"
                ));
            };
            for k in hobj.keys() {
                if k != "preToolUse" {
                    return Err(format!(
                        "projects[{i}].hooks has unknown key '{k}' — known keys: preToolUse"
                    ));
                }
            }
            if let Some(pre) = hobj.get("preToolUse") {
                if !pre.is_string() {
                    return Err(format!(
                        "projects[{i}].hooks.preToolUse must be a command string — e.g. {PROJECTS_EXAMPLE}"
                    ));
                }
            }
        }
        if let Some(mcp) = obj.get("mcp") {
            let Some(mobj) = mcp.as_object() else {
                return Err(format!(
                    "projects[{i}].mcp must be an object — e.g. {PROJECT_MCP_EXAMPLE}"
                ));
            };
            for k in mobj.keys() {
                if k != "on" {
                    return Err(format!(
                        "projects[{i}].mcp has unknown key '{k}' — known keys: on — e.g. {PROJECT_MCP_EXAMPLE}"
                    ));
                }
            }
            if let Some(on) = mobj.get("on") {
                if !is_non_empty_string_array(on) {
                    return Err(format!(
                        "projects[{i}].mcp.on must be an array of non-empty server names — e.g. {PROJECT_MCP_EXAMPLE}"
                    ));
                }
            }
        }
        if let Some(plugins) = obj.get("plugins") {
            validate_plugin_names(
                plugins,
                "on",
                &format!("projects[{i}].plugins"),
                PROJECT_PLUGINS_EXAMPLE,
                "",
            )?;
        }
    }
    Ok(())
}

pub fn validate_plugin_names(
    value: &Value,
    key: &str,
    path: &str,
    example: &str,
    where_str: &str,
) -> Result<(), String> {
    let Some(obj) = value.as_object() else {
        return Err(format!("{path}{where_str} must be an object — e.g. {example}"));
    };
    for k in obj.keys() {
        if k != key {
            return Err(format!(
                "{path}{where_str} has unknown key '{k}' — known keys: {key} — e.g. {example}"
            ));
        }
    }
    if let Some(list) = obj.get(key) {
        if !is_non_empty_string_array(list) {
            return Err(format!(
                "{path}.{key}{where_str} must be an array of non-empty plugin ids — e.g. {example}"
            ));
        }
        if let Some(swarm_id) = list
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .find(|s| is_swarm_plugin(s))
        {
            return Err(format!(
                "{path}.{key}{where_str} names '{swarm_id}' — swarm's own plugin carries the leaf guard hooks (they key off SWARM_LEAF), so it cannot be listed — e.g. {example}"
            ));
        }
    }
    Ok(())
}

pub fn validate_mcp(value: &Value, config_path: &str) -> Result<(), String> {
    let Some(obj) = value.as_object() else {
        return Err(format!(
            r#"mcp in {config_path} must be an object — e.g. "mcp": {{"off": ["blender"]}}"#
        ));
    };
    for k in obj.keys() {
        if k != "off" {
            return Err(format!(
                r#"mcp in {config_path} has unknown key '{k}' — known keys: off — e.g. "mcp": {{"off": ["blender"]}}"#
            ));
        }
    }
    if let Some(off) = obj.get("off") {
        if !is_non_empty_string_array(off) {
            return Err(format!(
                r#"mcp.off in {config_path} must be an array of non-empty server names — e.g. "mcp": {{"off": ["blender", "plugin:slack-bridge:slack-bridge-remote"]}}"#
            ));
        }
    }
    Ok(())
}

pub fn is_non_empty_string_array(v: &Value) -> bool {
    v.as_array()
        .is_some_and(|arr| arr.iter().all(|s| s.as_str().is_some_and(|t| !t.is_empty())))
}
