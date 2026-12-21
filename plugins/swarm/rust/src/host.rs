use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::Value;

pub const PLUGIN_KEY: &str = "swarm@andrewmaston1988-claude-plugins";

pub fn registry_path(home: &Path, override_env: Option<&str>) -> PathBuf {
    match override_env.filter(|s| !s.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => home
            .join(".claude")
            .join("plugins")
            .join("installed_plugins.json"),
    }
}

fn claude_install(registry: &Path) -> Result<Option<PathBuf>, String> {
    if !registry.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(registry).map_err(|e| e.to_string())?;
    let parsed: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let entries = parsed
        .get("plugins")
        .and_then(|p| p.get(PLUGIN_KEY))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let user_scoped: Vec<Value> = entries
        .iter()
        .filter(|e| e.get("scope").and_then(Value::as_str) == Some("user"))
        .cloned()
        .collect();
    let mut pool = if user_scoped.is_empty() {
        entries
    } else {
        user_scoped
    };
    pool.sort_by(|a, b| {
        let la = a.get("lastUpdated").and_then(Value::as_str).unwrap_or("");
        let lb = b.get("lastUpdated").and_then(Value::as_str).unwrap_or("");
        lb.cmp(la)
    });
    Ok(pool
        .first()
        .and_then(|e| e.get("installPath"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from))
}

fn codex_install(home: &Path) -> Result<Option<PathBuf>, String> {
    let Some((name, marketplace)) = PLUGIN_KEY.split_once('@') else {
        return Ok(None);
    };
    let config = home.join(".codex").join("config.toml");
    if !config.exists() {
        return Ok(None);
    }
    let header = format!("[plugins.\"{PLUGIN_KEY}\"]");
    let text = fs::read_to_string(&config).map_err(|e| e.to_string())?;
    let Some(at) = text.find(&header) else {
        return Ok(None);
    };
    let rest = &text[at + header.len()..];
    let table = rest.split("\n[").next().unwrap_or(rest);
    let enabled = table.lines().any(|line| {
        let trimmed = line.trim();
        let Some((k, v)) = trimmed.split_once('=') else {
            return false;
        };
        k.trim() == "enabled" && v.trim() == "true"
    });
    if !enabled {
        return Ok(None);
    }
    let base = home
        .join(".codex")
        .join("plugins")
        .join("cache")
        .join(marketplace)
        .join(name);
    if !base.exists() {
        return Ok(None);
    }
    let mut installs: Vec<(SystemTime, PathBuf)> = Vec::new();
    for entry in fs::read_dir(&base).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            installs.push((mtime, path));
        }
    }
    installs.sort_by(|a, b| b.0.cmp(&a.0));
    Ok(installs.into_iter().next().map(|(_, p)| p))
}

pub fn resolve_installed(home: &Path, registry_override: Option<&str>) -> Result<PathBuf, String> {
    let reg = registry_path(home, registry_override);
    let mut tried = Vec::new();

    match claude_install(&reg) {
        Ok(Some(path)) => return Ok(path),
        Ok(None) => tried.push(format!("claude: no install in {}", reg.display())),
        Err(e) => tried.push(format!("claude: {}: {e}", reg.display())),
    }

    if registry_override.filter(|s| !s.is_empty()).is_none() {
        let codex_cfg = home.join(".codex").join("config.toml");
        match codex_install(home) {
            Ok(Some(path)) => return Ok(path),
            Ok(None) => tried.push(format!("codex: no install in {}", codex_cfg.display())),
            Err(e) => tried.push(format!("codex: {}: {e}", codex_cfg.display())),
        }
    }

    Err(format!(
        "{PLUGIN_KEY} not installed ({}) — try /reload-plugins",
        tried.join("; ")
    ))
}

/// Port of `hostFromInstallPath` (`src/host.mjs:36-40`).
pub fn host_from_install_path(path: &Path) -> &'static str {
    let s = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    if s.contains("/.codex/") {
        "codex"
    } else if s.contains("/.claude/") {
        "claude"
    } else {
        "unknown"
    }
}

/// Canonical Node-compatible platform tag (`"win32"`, `"darwin"`, `"linux"`).
pub fn current_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

/// Canonical host identity matching JS `hostId` (`src/wsl/paths.mjs:70-72`):
/// `wsl:<distro>` when `WSL_DISTRO_NAME` is set, else `<platform>:<hostname>`.
pub fn host_id(env: &std::collections::HashMap<String, String>) -> String {
    if let Some(distro) = env.get("WSL_DISTRO_NAME").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return format!("wsl:{distro}");
    }
    let hname = env
        .get("COMPUTERNAME")
        .or_else(|| env.get("HOSTNAME"))
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("localhost");
    format!("{}:{hname}", current_platform())
}

pub fn current_host_id() -> String {
    let env: std::collections::HashMap<String, String> = std::env::vars().collect();
    host_id(&env)
}

pub fn same_host(a: &str, b: &str) -> bool {
    a == b || (a.starts_with("wsl:") && b.starts_with("wsl:") && a.eq_ignore_ascii_case(b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn host_from_install_path_detects_claude_codex_and_unknown() {
        assert_eq!(host_from_install_path(Path::new("/home/u/.claude/plugins/cache/swarm")), "claude");
        assert_eq!(host_from_install_path(Path::new("/home/u/.codex/plugins/swarm")), "codex");
        assert_eq!(host_from_install_path(Path::new("/code/claude-plugin-marketplace/plugins/swarm")), "unknown");
    }

    #[test]
    fn same_host_compares_case_insensitively_for_wsl_distros() {
        assert!(same_host("wsl:Ubuntu", "wsl:ubuntu"));
        assert!(!same_host("wsl:ubuntu", "win32"));
    }
}
