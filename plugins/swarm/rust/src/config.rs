use serde_json::{Map, Value};
use std::fs;
use std::path::Path;

use crate::config_leaf_checks::{
    PLUGINS_OFF_EXAMPLE, is_non_empty_string_array, validate_mcp, validate_plugin_names,
    validate_projects,
};
use crate::roots::is_windows_path;

pub const DEFAULT_TIMEOUT_MS: u64 = 3_600_000;
pub const DEFAULT_HEARTBEAT_MS: i64 = 15_000;
pub const DEFAULT_QUOTA_PATTERNS: &[&str] = &[
    "usage limit reached",
    "out of extra usage",
    "hit your limit",
    "limit will reset",
];
pub const DEFAULT_RATE_LIMIT_PATTERNS: &[&str] = &["rate limit", "too many requests"];
const RECLAIM_DIRS_EXAMPLE: &str = r#""reclaimDirs": ["target", "node_modules"]"#;
const WSL_EXAMPLE: &str = r#""wsl": {"distro": "my-distro"}"#;
const WSL_KEYS: &[&str] = &["distro", "port", "cloneRoot", "treeRoot", "overrides"];

pub fn deep_merge(base: &Value, over: &Value) -> Value {
    let (Some(b), Some(o)) = (base.as_object(), over.as_object()) else {
        return over.clone();
    };
    let mut out = b.clone();
    for (k, v) in o {
        let merged = match out.get(k) {
            Some(bv) if bv.is_object() && v.is_object() => deep_merge(bv, v),
            _ => v.clone(),
        };
        out.insert(k.clone(), merged);
    }
    Value::Object(out)
}

pub fn get_path<'a>(obj: &'a Value, key: &str) -> Option<&'a Value> {
    let mut cur = obj;
    for part in key.split('.') {
        cur = cur.as_object()?.get(part)?;
    }
    Some(cur)
}

fn secs_as_ms(cfg: &Value, key: &str, default_secs: f64) -> i64 {
    (cfg.get(key).and_then(Value::as_f64).unwrap_or(default_secs) * 1000.0) as i64
}

pub fn heartbeat_ms(cfg: &Value) -> i64 {
    secs_as_ms(cfg, "heartbeatSecs", 15.0).max(50)
}

/// How long a running leaf may stay silent before it reads as quiet.
pub fn quiet_warn_ms(cfg: &Value) -> i64 {
    secs_as_ms(cfg, "quietWarnSecs", 60.0)
}

/// How many characters of a dependency's answer one inlined copy may carry.
pub fn result_inline_cap(cfg: &Value) -> usize {
    cfg.get("resultInlineCap").and_then(Value::as_u64).unwrap_or(4_000) as usize
}

pub fn runs_key_for(toplevel: &str) -> String {
    toplevel
        .chars()
        .map(|c| if matches!(c, '\\' | '/' | ':') { '-' } else { c })
        .collect()
}

pub fn worktree_branch_prefix(cfg: Option<&Value>) -> &str {
    cfg.and_then(|c| c.get("worktreeBranchPrefix"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("swarm/")
}

pub fn prune_nudge_enabled(cfg: Option<&Value>) -> bool {
    cfg.and_then(|c| c.get("swarm"))
        .and_then(|s| s.get("pruneNudge"))
        .and_then(Value::as_bool)
        != Some(false)
}

pub fn normalize_config_input(input: &Value) -> Result<Value, String> {
    let Some(user) = input.as_object() else {
        return Err("swarm config must be an object".to_string());
    };
    for key in ["providers", "provider", "codex"] {
        if let Some(v) = user.get(key) {
            if !v.is_object() {
                return Err(format!("{key} must be an object"));
            }
        }
    }
    let mut normalized = Map::new();
    for (k, v) in user {
        if k != "provider" && k != "codex" && k != "providers" {
            normalized.insert(k.clone(), v.clone());
        }
    }
    let canonical = user
        .get("providers")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut providers = canonical.clone();
    if let Some(legacy_ollama) = user.get("provider").filter(|v| v.is_object()) {
        let base_ollama = canonical
            .get("ollama")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        providers.insert("ollama".to_string(), deep_merge(legacy_ollama, &base_ollama));
    }
    if let Some(legacy_codex) = user.get("codex").filter(|v| v.is_object()) {
        let base_codex = canonical
            .get("codex")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        providers.insert("codex".to_string(), deep_merge(legacy_codex, &base_codex));
    }
    normalized.insert("providers".to_string(), Value::Object(providers));
    Ok(Value::Object(normalized))
}

pub fn load(plugin_root: &Path, state_dir: &Path, override_path: Option<&Path>) -> Result<Value, String> {
    let defaults_path = plugin_root.join("config.default.json");
    let defaults_text = fs::read_to_string(&defaults_path)
        .map_err(|e| format!("failed to read defaults at {}: {e}", defaults_path.display()))?;
    let defaults: Value = serde_json::from_str(&defaults_text)
        .map_err(|e| format!("invalid defaults JSON: {e}"))?;

    let user_path = override_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| state_dir.join("config.json"));
    let user_path_str = user_path.to_string_lossy().into_owned();

    let user = if user_path.exists() {
        let raw = fs::read_to_string(&user_path)
            .map_err(|e| format!("swarm config at {user_path_str} is not valid JSON: {e}"))?;
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|e| format!("swarm config at {user_path_str} is not valid JSON: {e}"))?;
        Some(parsed)
    } else {
        None
    };

    let mut cfg = if let Some(ref u) = user {
        let norm = normalize_config_input(u)?;
        let mut merged = deep_merge(&defaults, &norm);
        if get_path(&norm, "providers.claude.enabled").is_none() {
            if let Some(claude) = merged
                .get_mut("providers")
                .and_then(Value::as_object_mut)
                .and_then(|p| p.get_mut("claude"))
                .and_then(Value::as_object_mut)
            {
                claude.insert("enabled".to_string(), Value::Bool(true));
            }
        }
        merged
    } else {
        defaults
    };

    validate_config(&cfg, &user_path_str)?;
    // Mirror `addLegacyProviderView` only when needed; consumers read `providers.ollama`.
    let _ = &mut cfg;
    Ok(cfg)
}

fn is_abs_or_win_drive(s: &str) -> bool {
    Path::new(s).is_absolute() || is_windows_path(s)
}

fn validate_allowed_roots(value: Option<&Value>, label: &str) -> Result<(), String> {
    let Some(v) = value else { return Ok(()) };
    if !is_non_empty_string_array(v) {
        return Err(format!("{label} must be an array of non-empty path strings"));
    }
    for root in v.as_array().unwrap().iter().filter_map(Value::as_str) {
        if !is_abs_or_win_drive(root) {
            return Err(format!(
                r#"{label} entries must be absolute paths — e.g. "C:/code" or "/home/you/code" instead of '{root}'"#
            ));
        }
    }
    Ok(())
}

fn validate_mem_floor(cfg: &Value, key: &str) -> Result<i64, String> {
    let v = cfg.get(key).and_then(Value::as_i64);
    match v {
        Some(n) if n >= 0 => Ok(n),
        _ => Err(format!(
            r#"{key} must be a non-negative integer (MB) — e.g. "{key}": 2048 in ~/.swarm/config.json; 0 disables it"#
        )),
    }
}

fn validate_wsl(wsl: Option<&Value>, config_path: &str) -> Result<(), String> {
    let Some(v) = wsl.filter(|v| !v.is_null()) else {
        return Ok(());
    };
    let Some(obj) = v.as_object() else {
        return Err(format!(
            "wsl must be an object or null — e.g. {WSL_EXAMPLE} in ~/.swarm/config.json"
        ));
    };
    for key in obj.keys() {
        if !WSL_KEYS.contains(&key.as_str()) {
            return Err(format!(
                "wsl has unknown key '{key}' — known keys: {} — e.g. {WSL_EXAMPLE}",
                WSL_KEYS.join(", ")
            ));
        }
    }
    if obj.get("distro").and_then(Value::as_str).is_none_or(str::is_empty) {
        return Err(format!(
            "wsl.distro must be a non-empty string — e.g. {WSL_EXAMPLE} in ~/.swarm/config.json"
        ));
    }
    if let Some(port) = obj.get("port") {
        let valid = port.as_i64().is_some_and(|p| (1024..=65535).contains(&p));
        if !valid {
            return Err(
                r#"wsl.port must be an integer from 1024 to 65535 — e.g. "wsl": {"distro": "my-distro", "port": 7332}"#
                    .to_string(),
            );
        }
    }
    for key in ["cloneRoot", "treeRoot"] {
        if let Some(val) = obj.get(key) {
            let valid = val
                .as_str()
                .is_some_and(|s| s.starts_with('/') || s.starts_with("~/"));
            if !valid {
                return Err(format!(
                    r#"wsl.{key} must start with "/" or "~/" — e.g. "wsl": {{"distro": "my-distro", "{key}": "~/code"}}"#
                ));
            }
        }
    }
    if let Some(overrides) = obj.get("overrides") {
        let Some(oobj) = overrides.as_object() else {
            return Err(
                r#"wsl.overrides must be an object — e.g. "wsl": {"distro": "my-distro", "overrides": {"notifyCmd": null}}"#
                    .to_string(),
            );
        };
        for (k, val) in oobj {
            let res = match k.as_str() {
                "projects" => validate_projects(val),
                "mcp" => validate_mcp(val, config_path),
                "notifyCmd" => {
                    if !val.is_null() && val.as_str().is_none_or(str::is_empty) {
                        Err("must be null or a non-empty command string".to_string())
                    } else {
                        Ok(())
                    }
                }
                "claudePath" => {
                    if val.as_str().is_none_or(str::is_empty) {
                        Err("must be a non-empty command string".to_string())
                    } else {
                        Ok(())
                    }
                }
                _ => {
                    return Err(format!(
                        "wsl.overrides has unknown key '{k}' — known keys: projects, mcp, notifyCmd, claudePath"
                    ));
                }
            };
            if let Err(msg) = res {
                return Err(format!("wsl.overrides.{k}: {msg}"));
            }
        }
    }
    Ok(())
}

pub fn validate_config(cfg: &Value, config_path: &str) -> Result<(), String> {
    let Some(providers) = cfg.get("providers").and_then(Value::as_object) else {
        return Err(
            r#"providers must be an object — e.g. "providers": {"codex": {"enabled": false}}"#
                .to_string(),
        );
    };
    validate_allowed_roots(cfg.get("allowedRoots"), "allowedRoots")?;
    for (id, p) in providers {
        let Some(pobj) = p.as_object() else {
            return Err(format!("providers.{id} must be an object"));
        };
        if !pobj.get("enabled").is_some_and(Value::is_boolean) {
            return Err(format!("providers.{id}.enabled must be true or false"));
        }
        validate_allowed_roots(pobj.get("allowedRoots"), &format!("providers.{id}.allowedRoots"))?;
    }
    if let Some(tr) = cfg.get("treeRoot").filter(|v| !v.is_null()) {
        if tr.as_str().is_none_or(|s| s.is_empty() || !is_abs_or_win_drive(s)) {
            return Err(format!(
                r#"treeRoot must be null (the default, <swarmHome>/.worktrees) or an absolute path — e.g. "C:/swarm-trees" or "/mnt/d/swarm-trees" instead of '{tr}'"#
            ));
        }
    }
    if let Some(rd) = cfg.get("reclaimDirs") {
        let Some(arr) = rd.as_array() else {
            return Err(format!(
                "reclaimDirs must be an array of directory names — e.g. {RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json; [] turns reclaim off"
            ));
        };
        for (i, entry) in arr.iter().enumerate() {
            let Some(s) = entry.as_str().filter(|s| !s.is_empty()) else {
                return Err(format!(
                    "reclaimDirs[{i}] must be a non-empty directory name — e.g. {RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json; [] turns reclaim off"
                ));
            };
            if s.contains('/') || s.contains('\\') {
                return Err(format!(
                    "reclaimDirs[{i}] '{s}' must be a bare directory name, not a path — e.g. {RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json"
                ));
            }
            if matches!(s, "." | ".." | ".git") {
                return Err(format!(
                    "reclaimDirs[{i}] '{s}' is refused — '.' and '..' would escape the tree and '.git' holds the worktree's link — name a build dir instead, e.g. {RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json"
                ));
            }
        }
    }
    validate_wsl(cfg.get("wsl"), config_path)?;
    if let Some(dl) = cfg.get("modelDenylist") {
        if !is_non_empty_string_array(dl) {
            return Err(format!(
                "modelDenylist in {config_path} must be an array of non-empty strings"
            ));
        }
    }
    if !cfg.get("disable1mContext").is_some_and(Value::is_boolean) {
        return Err(
            r#"disable1mContext must be true or false — e.g. "disable1mContext": false in ~/.swarm/config.json gives every Claude leaf the 1M window"#
                .to_string(),
        );
    }
    if let Some(money) = get_path(cfg, "display.money") {
        if !money.is_boolean() {
            return Err(
                r#"display.money must be true or false — e.g. "display": {"money": true} in ~/.swarm/config.json shows dollar figures beside the work tokens; leave it out to show none"#
                    .to_string(),
            );
        }
    }
    if let Some(projects) = cfg.get("projects") {
        validate_projects(projects)?;
    }
    if let Some(mcp) = cfg.get("mcp") {
        validate_mcp(mcp, config_path)?;
    }
    if let Some(plugins) = cfg.get("plugins") {
        validate_plugin_names(
            plugins,
            "off",
            "plugins",
            PLUGINS_OFF_EXAMPLE,
            &format!(" in {config_path}"),
        )?;
    }
    let min_free = validate_mem_floor(cfg, "minFreeMemMb")?;
    let valve_free = validate_mem_floor(cfg, "valveFreeMemMb")?;
    if min_free > 0 && valve_free > min_free {
        return Err(format!(
            "valveFreeMemMb ({valve_free}) must not exceed minFreeMemMb ({min_free}) — the valve would fire before the spawn floor ever parks a leaf; lower valveFreeMemMb or raise minFreeMemMb in ~/.swarm/config.json"
        ));
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct WslSettings {
    pub distro: String,
    pub port: u16,
    pub clone_root: String,
    pub tree_root: String,
    pub overrides: Value,
}

/// Port of `wslSettings(cfg)` (`src/config.mjs`).
pub const DEFAULT_WSL_PORT: u16 = 7332;

pub fn wsl_settings(cfg: &Value) -> Option<WslSettings> {
    let w = cfg.get("wsl")?.as_object()?;
    let distro = w
        .get("distro")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let port = w
        .get("port")
        .and_then(Value::as_u64)
        .and_then(|p| u16::try_from(p).ok())
        .filter(|&p| p > 0)
        .unwrap_or(DEFAULT_WSL_PORT);
    let clone_root = w
        .get("cloneRoot")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("~/code")
        .to_string();
    let tree_root = w
        .get("treeRoot")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("~/.swarm/.worktrees")
        .to_string();
    let overrides = w
        .get("overrides")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    Some(WslSettings {
        distro,
        port,
        clone_root,
        tree_root,
        overrides,
    })
}

#[cfg(test)]
mod timing_tests {
    use super::*;

    #[test]
    fn both_timing_keys_take_part_seconds() {
        let cfg = serde_json::json!({ "heartbeatSecs": 1.5, "quietWarnSecs": 1.5 });
        assert_eq!((heartbeat_ms(&cfg), quiet_warn_ms(&cfg)), (1_500, 1_500));
        let unset = serde_json::json!({});
        assert_eq!((heartbeat_ms(&unset), quiet_warn_ms(&unset)), (15_000, 60_000));
    }
}

#[cfg(test)]
#[path = "config_tests.rs"]
mod tests;
