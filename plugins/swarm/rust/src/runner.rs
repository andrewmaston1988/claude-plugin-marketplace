use serde_json::Value;

use crate::provider::ProviderKind;

pub const REGISTERED_PARSERS: &[&str] = &["claude", "codex", "cursor", "antigravity"];

pub fn has_registered_parser(parser: &str) -> bool {
    let lower = parser.to_ascii_lowercase();
    REGISTERED_PARSERS.iter().any(|p| *p == lower)
}

/// Port of `runnerOf` / `transcriptRunner` (`src/dispatch.mjs:104-112`).
pub fn runner_of(task: &Value, cfg: &Value) -> String {
    let Some(provider) = task
        .get("provider")
        .and_then(Value::as_str)
        .and_then(ProviderKind::parse)
    else {
        return "unknown".to_string();
    };
    provider.transcript_runner(cfg)
}

/// Resolve the runner id for a provider, rejecting authored overrides (`src/runners.mjs:58-69`).
pub fn resolve_runner(
    provider_id: &str,
    expected_runner: Option<&str>,
    authored_runner: Option<&str>,
) -> Result<&'static str, String> {
    if authored_runner.is_some() {
        return Err("runner is derived from provider and cannot be authored".to_string());
    }
    let kind = ProviderKind::parse(provider_id)
        .ok_or_else(|| format!("unknown provider '{provider_id}'"))?;
    let runner_id = kind.runner_id();
    if let Some(exp) = expected_runner
        && exp != runner_id
    {
        return Err(format!(
            "provider '{provider_id}' cannot use runner '{exp}'; expected '{runner_id}'"
        ));
    }
    Ok(runner_id)
}
