pub mod antigravity;
pub mod catalog;
pub mod claude;
pub mod codex;
pub mod cursor;

use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

use crate::providers::provider_config;

const MODEL_MAX_CHARS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ProviderKind {
    Claude,
    Ollama,
    Codex,
    Cursor,
    Antigravity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RosterHydration {
    Local,
    Network,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedIdentity {
    pub provider: ProviderKind,
    pub model: String,
}

impl ProviderKind {
    pub const ALL: &'static [ProviderKind] = &[
        ProviderKind::Claude,
        ProviderKind::Ollama,
        ProviderKind::Codex,
        ProviderKind::Cursor,
        ProviderKind::Antigravity,
    ];

    pub fn parse(id: &str) -> Option<Self> {
        match id.trim().to_ascii_lowercase().as_str() {
            "claude" => Some(Self::Claude),
            "ollama" => Some(Self::Ollama),
            "codex" => Some(Self::Codex),
            "cursor" => Some(Self::Cursor),
            "antigravity" => Some(Self::Antigravity),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Ollama => "ollama",
            Self::Codex => "codex",
            Self::Cursor => "cursor",
            Self::Antigravity => "antigravity",
        }
    }

    pub fn runner_id(self) -> &'static str {
        match self {
            Self::Claude | Self::Ollama => "claude",
            Self::Codex => "codex",
            Self::Cursor => "cursor",
            Self::Antigravity => "antigravity",
        }
    }

    pub fn default_enabled(self) -> bool {
        matches!(self, Self::Claude | Self::Ollama)
    }

    pub fn enabled(self, cfg: &Value) -> bool {
        provider_config(cfg, self.id())
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| self.default_enabled())
    }

    pub fn effort_in_model_id(self) -> bool {
        matches!(self, Self::Cursor | Self::Antigravity)
    }

    /// Optional runner-level edit override (`canEditFiles` in JS):
    /// Cursor and Antigravity are always-writers (`Some(true)`).
    pub fn can_edit_files(self) -> Option<bool> {
        match self {
            Self::Cursor | Self::Antigravity => Some(true),
            _ => None,
        }
    }

    pub fn roster_hydration(self) -> RosterHydration {
        match self {
            Self::Claude => RosterHydration::Local,
            _ => RosterHydration::Network,
        }
    }

    pub fn transcript_runner(self, cfg: &Value) -> String {
        match self {
            Self::Ollama => claude::ollama_transcript_runner(cfg),
            other => other.runner_id().to_string(),
        }
    }

    pub fn validate_task(
        self,
        task: &Value,
        env: &HashMap<String, String>,
        home: Option<&Path>,
    ) -> Vec<String> {
        let model = task.get("model").and_then(Value::as_str).unwrap_or("");
        match self {
            Self::Claude => claude::claude_model_problem(model, env).into_iter().collect(),
            Self::Ollama => Vec::new(),
            Self::Codex => codex::codex_model_problem(model).into_iter().collect(),
            Self::Cursor => cursor::validate_cursor_task(task, home),
            Self::Antigravity => antigravity::validate_antigravity_task(task, home),
        }
    }

    pub fn build_argv(self, task: &Value, prompt: &str, cfg: &Value) -> Result<Vec<String>, String> {
        let empty_env = HashMap::new();
        let wrapper = crate::invocation::hook_wrapper_path(Path::new("."));
        let ctx = crate::invocation::InvocationContext {
            config: cfg,
            plugin_root: Path::new("."),
            env: &empty_env,
            schema_path: None,
            additional_dirs: &[],
            executable_override: None,
        };
        let inv = match self {
            Self::Claude => crate::invocation::build_claude_invocation(task, prompt, cfg, &empty_env, &wrapper),
            Self::Ollama => crate::invocation::build_ollama_invocation(task, prompt, cfg, &empty_env, &wrapper)?,
            Self::Codex => crate::invocation::build_codex_invocation(task, prompt, &ctx)?,
            Self::Cursor => crate::invocation::build_cursor_invocation(task, prompt, &ctx)?,
            Self::Antigravity => crate::invocation::build_antigravity_invocation(task, prompt, &ctx)?,
        };
        Ok(inv.argv)
    }
}

fn quote_model(text: &str) -> String {
    let prefix: String = text.chars().take(60).collect();
    let quoted = serde_json::to_string(&prefix).unwrap_or_else(|_| format!("\"{prefix}\""));
    if text.chars().count() > 60 {
        format!("{quoted}… ({} characters)", text.chars().count())
    } else {
        quoted
    }
}

fn model_shape_problem(authored: &str) -> Option<String> {
    if authored
        .chars()
        .any(|c| c.is_whitespace() || (c as u32) < 0x20 || (c as u32) == 0x7f)
    {
        return Some(format!(
            "model {} is not a model id — it carries whitespace or a control character; \"model\" takes one id such as \"claude-opus-5\", and prompt text belongs in \"prompt\"",
            quote_model(authored)
        ));
    }
    if authored.chars().count() > MODEL_MAX_CHARS {
        return Some(format!(
            "model {} is {} characters, over the {MODEL_MAX_CHARS}-character limit — \"model\" takes one id such as \"claude-opus-5\", and prompt text belongs in \"prompt\"",
            quote_model(authored),
            authored.chars().count()
        ));
    }
    None
}

fn enabled_ids_label(cfg: &Value) -> String {
    let ids: Vec<&str> = ProviderKind::ALL
        .iter()
        .copied()
        .filter(|p| p.enabled(cfg))
        .map(ProviderKind::id)
        .collect();
    if ids.is_empty() {
        "none enabled".to_string()
    } else {
        ids.join(", ")
    }
}

/// Port of `registry.resolve` (`src/providers.mjs:440-455`).
pub fn resolve_provider_identity(
    task: &Value,
    cfg: &Value,
    allow_disabled: bool,
) -> Result<ResolvedIdentity, String> {
    let Some(authored_model) = task.get("model").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) else {
        return Err("provider resolution requires a non-empty model".to_string());
    };
    if let Some(problem) = model_shape_problem(authored_model) {
        return Err(problem);
    }
    let model = authored_model.trim().to_string();
    let Some(raw_provider) = task
        .get("provider")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return Err(format!(
            "model '{model}' has no \"provider\" — every leaf names one and nothing is inferred. Add \"provider\" beside \"model\" (registered: {})",
            enabled_ids_label(cfg)
        ));
    };
    let Some(kind) = ProviderKind::parse(raw_provider) else {
        return Err(format!(
            "unknown provider '{raw_provider}' (registered: {})",
            enabled_ids_label(cfg)
        ));
    };
    if !allow_disabled && !kind.enabled(cfg) {
        return Err(format!(
            "provider '{}' is disabled — run /swarm:swarm setup to choose the providers swarm may dispatch to, or set providers.{}.enabled to true in ~/.swarm/config.json",
            kind.id(),
            kind.id()
        ));
    }
    Ok(ResolvedIdentity {
        provider: kind,
        model,
    })
}

/// Port of `matchDenylist` (`src/manifest-model-gates.mjs:15-20`).
pub fn match_denylist(model: &str, cfg: &Value) -> Option<String> {
    let lower = model.to_ascii_lowercase();
    cfg.get("modelDenylist")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(Value::as_str)
        .find(|e| !e.is_empty() && lower.contains(&e.to_ascii_lowercase()))
        .map(str::to_string)
}

pub fn check_denylist(model: &str, label: &str, cfg: &Value, errors: &mut Vec<String>) {
    if let Some(hit) = match_denylist(model, cfg) {
        errors.push(format!(
            "{label}: model '{model}' is denylisted in config (matched '{hit}') — remove it from modelDenylist in ~/.swarm/config.json or pick another model; see 'swarm models'"
        ));
    }
}

/// Shared MCP config overlap check for providers that cannot switch MCP off (Cursor, Antigravity).
pub(crate) fn check_mcp_overlaps(
    off: &[String],
    files: &[std::path::PathBuf],
    label: &str,
    problems: &mut Vec<String>,
) {
    for file in files {
        let text = match std::fs::read_to_string(file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                problems.push(format!("Cannot read {label} MCP config {}: {e}", file.display()));
                continue;
            }
        };
        if text.trim().is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                problems.push(format!("Cannot read {label} MCP config {}: {e}", file.display()));
                continue;
            }
        };
        let Some(obj) = parsed.as_object() else {
            problems.push(format!(
                "Cannot read {label} MCP config {}: invalid mcpServers",
                file.display()
            ));
            continue;
        };
        let servers = match obj.get("mcpServers") {
            None => continue,
            Some(v) if v.is_object() => v.as_object().unwrap(),
            Some(_) => {
                problems.push(format!(
                    "Cannot read {label} MCP config {}: invalid mcpServers",
                    file.display()
                ));
                continue;
            }
        };
        let overlap: Vec<&str> = off
            .iter()
            .filter(|name| servers.contains_key(name.as_str()))
            .map(String::as_str)
            .collect();
        if !overlap.is_empty() {
            problems.push(format!(
                "{label} cannot switch MCP off: {} present in {}",
                overlap.join(", "),
                file.display()
            ));
        }
    }
}

/// Shared `writeRoots` confinement check for always-writer providers (Cursor, Antigravity).
pub(crate) fn check_write_roots_unconfined(task: &Value, label: &str, problems: &mut Vec<String>) {
    let Some(wr) = task.get("writeRoots").and_then(Value::as_array) else {
        return;
    };
    let cwd = task.get("cwd").and_then(Value::as_str);
    let out_dir = task.get("outputDir").and_then(Value::as_str);
    let allowed: Vec<&str> = [cwd, out_dir]
        .into_iter()
        .flatten()
        .filter(|s| !s.is_empty())
        .collect();
    let bad = wr.iter().any(|r| {
        r.get("kind").and_then(Value::as_str) != Some("directory")
            || r.get("path").and_then(Value::as_str).is_none_or(|p| {
                !allowed.iter().any(|a| {
                    crate::roots::normalize_for_compare(p)
                        == crate::roots::normalize_for_compare(a)
                })
            })
    });
    if bad {
        problems.push(format!(
            "{label} cannot confine writes to typed roots — it writes anywhere in the tree; remove writeRoots"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolves_enabled_refuses_disabled_and_malformed() {
        let cfg = json!({
            "providers": {
                "claude": { "enabled": true },
                "codex": { "enabled": false }
            }
        });
        let ok = resolve_provider_identity(
            &json!({ "provider": "claude", "model": "claude-opus-5" }),
            &cfg,
            false,
        );
        assert_eq!(ok.unwrap().provider, ProviderKind::Claude);

        let dis = resolve_provider_identity(
            &json!({ "provider": "codex", "model": "gpt-5" }),
            &cfg,
            false,
        );
        assert!(dis.unwrap_err().contains("is disabled"));

        let bad = resolve_provider_identity(
            &json!({ "provider": "claude", "model": "not a model id" }),
            &cfg,
            false,
        );
        assert!(bad.unwrap_err().contains("whitespace"));
    }

    #[test]
    fn cursor_shell_grant_always_includes_deny_array() {
        let merged = cursor::merge_cursor_shell_grant(Some(&json!({ "permissions": { "allow": ["Read"] } })));
        assert_eq!(merged["permissions"]["deny"], json!([]));
        assert_eq!(merged["permissions"]["allow"], json!(["Read", "Shell(*)"]));
    }
}
