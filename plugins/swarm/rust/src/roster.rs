use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use crate::clock::now_ms;
use crate::discovery::{
    merge_provider_model_caches, provider_qualified_models, visible_models,
};
use crate::fsx;
use crate::provider::catalog::{claude_catalog_identity, read_claude_catalog};
use crate::provider::{ProviderKind, RosterHydration};

pub const ROSTER_TTL_MS: i64 = 12 * 60 * 60 * 1000;
const ROSTER_FILENAME: &str = "models-cache.json";

pub fn roster_path(home: &Path) -> PathBuf {
    home.join(ROSTER_FILENAME)
}

#[derive(Debug, Default)]
pub struct RosterEnvelope {
    pub providers: Map<String, Value>,
    pub errors: BTreeMap<String, String>,
}

pub fn read_roster_file(home: &Path) -> Result<Option<Value>, String> {
    let p = roster_path(home);
    match fs::read_to_string(&p) {
        Ok(raw) => serde_json::from_str(&raw)
            .map(Some)
            .map_err(|e| format!("models cache is unreadable: {} ({e})", p.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("models cache is unreadable: {} ({e})", p.display())),
    }
}

pub fn write_roster_envelope(providers: &Map<String, Value>, home: &Path) -> Result<PathBuf, String> {
    let p = roster_path(home);
    let val = json!({ "providers": Value::Object(providers.clone()) });
    let bytes = crate::json::to_pretty_js(&val);
    fsx::write_bytes_atomic(&p, bytes.as_bytes()).map_err(|e| e.to_string())?;
    Ok(p)
}

fn carry_forward(flat: &Value, home: &Path) -> Result<RosterEnvelope, String> {
    let p = roster_path(home);
    let hydrated_at = fsx::mtime_ms(&p).unwrap_or(0);
    let mut by_provider: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut errors = BTreeMap::new();
    if let Some(arr) = flat.get("models").and_then(Value::as_array) {
        for row in arr {
            let Some(prov) = row.get("provider").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                let m = row.get("model").and_then(Value::as_str).unwrap_or("?");
                errors.insert(
                    format!("migrate:{m}"),
                    format!("old-shape roster row \"{m}\" has no provider — dropped"),
                );
                continue;
            };
            by_provider
                .entry(prov.to_string())
                .or_default()
                .push(row.clone());
        }
    }
    let mut providers = Map::new();
    for (id, models) in by_provider {
        providers.insert(
            id,
            json!({
                "hydratedAt": hydrated_at,
                "source": Value::Null,
                "models": models,
            }),
        );
    }
    let _ = write_roster_envelope(&providers, home);
    Ok(RosterEnvelope { providers, errors })
}

/// Port of `readRosterEnvelope` (`src/roster.mjs:78-83`).
pub fn read_roster_envelope(home: &Path) -> Result<RosterEnvelope, String> {
    let Some(parsed) = read_roster_file(home)? else {
        return Ok(RosterEnvelope::default());
    };
    if let Some(provs) = parsed.get("providers").and_then(Value::as_object) {
        return Ok(RosterEnvelope {
            providers: provs.clone(),
            errors: BTreeMap::new(),
        });
    }
    carry_forward(&parsed, home)
}

pub fn write_roster_entry(provider: &str, entry: Value, home: &Path) -> Result<(), String> {
    let mut env = read_roster_envelope(home)?;
    env.providers.insert(provider.to_string(), entry);
    write_roster_envelope(&env.providers, home)?;
    Ok(())
}

/// Port of `rosterModels` (`src/roster.mjs:94-96`).
pub fn roster_models(providers: &Map<String, Value>) -> Vec<Value> {
    let lists: Vec<Vec<Value>> = providers
        .values()
        .map(|entry| {
            entry
                .get("models")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        })
        .collect();
    merge_provider_model_caches(&lists)
}

/// Port of `bankRosterEntry` (`src/roster.mjs:115-124`): preserves cached models on empty refresh.
pub fn bank_roster_entry(
    id: &str,
    rows: &[Value],
    prior: Option<&Value>,
    source: Option<&str>,
    now: i64,
    home: &Path,
    errors: &mut BTreeMap<String, String>,
) {
    let models = provider_qualified_models(id, rows);
    let prior_len = prior
        .and_then(|p| p.get("models"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if models.is_empty() && prior_len > 0 {
        let message = format!(
            "model discovery returned no rows for {id} — kept the {prior_len} cached model(s)"
        );
        errors.insert(id.to_string(), message.clone());
        let mut kept = prior.and_then(Value::as_object).cloned().unwrap_or_default();
        kept.insert(
            "source".to_string(),
            source
                .map(|s| Value::String(s.to_string()))
                .unwrap_or(Value::Null),
        );
        kept.insert("lastError".to_string(), Value::String(message));
        kept.insert("lastAttemptAt".to_string(), json!(now));
        let _ = write_roster_entry(id, Value::Object(kept), home);
        return;
    }
    let entry = json!({
        "hydratedAt": now,
        "source": source,
        "models": models,
    });
    let _ = write_roster_entry(id, entry, home);
}

/// Port of `recordRosterFailure` (`src/roster.mjs:126-130`).
pub fn record_roster_failure(
    id: &str,
    error: &str,
    prior: Option<&Value>,
    now: i64,
    home: &Path,
    errors: &mut BTreeMap<String, String>,
) {
    errors.insert(id.to_string(), error.to_string());
    let mut entry = prior.and_then(Value::as_object).cloned().unwrap_or_default();
    entry.entry("hydratedAt".to_string()).or_insert_with(|| json!(0));
    entry.entry("source".to_string()).or_insert(Value::Null);
    entry
        .entry("models".to_string())
        .or_insert_with(|| Value::Array(Vec::new()));
    entry.insert("lastError".to_string(), Value::String(error.to_string()));
    entry.insert("lastAttemptAt".to_string(), json!(now));
    let _ = write_roster_entry(id, Value::Object(entry), home);
}

#[derive(Debug, Default)]
pub struct ModelRosterResult {
    pub models: Vec<Value>,
    pub errors: BTreeMap<String, String>,
}

/// Port of `modelRoster` (`src/roster.mjs:135-174`): synchronous, local hydration only.
pub fn model_roster(
    home: &Path,
    cfg: &Value,
    env: &HashMap<String, String>,
    now: Option<i64>,
) -> ModelRosterResult {
    let now = now.unwrap_or_else(now_ms);
    let envelope = match read_roster_envelope(home) {
        Ok(e) => e,
        Err(msg) => {
            let mut errors = BTreeMap::new();
            errors.insert("file".to_string(), msg);
            return ModelRosterResult {
                models: Vec::new(),
                errors,
            };
        }
    };
    let mut errors = envelope.errors;
    for kind in ProviderKind::ALL.iter().copied() {
        if kind.roster_hydration() != RosterHydration::Local || !kind.enabled(cfg) {
            continue;
        }
        if kind == ProviderKind::Claude {
            let entry = envelope.providers.get("claude");
            let current_source = claude_catalog_identity(env);
            let stored_source = entry.and_then(|e| e.get("source")).and_then(Value::as_str);
            if stored_source == current_source.as_deref() && entry.is_some() {
                continue;
            }
            let rows = read_claude_catalog(env);
            bank_roster_entry(
                "claude",
                &rows,
                entry,
                current_source.as_deref(),
                now,
                home,
                &mut errors,
            );
        }
    }
    let final_env = read_roster_envelope(home).unwrap_or_default();
    ModelRosterResult {
        models: roster_models(&final_env.providers),
        errors,
    }
}

pub fn provider_enabled(cfg: &Value, row: &Value) -> bool {
    let p = row
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("ollama");
    ProviderKind::parse(p).is_some_and(|k| k.enabled(cfg))
}

/// Port of `visibleProviderModels` (`src/roster.mjs:185-193`).
pub fn visible_provider_models(
    rows: &[Value],
    is_denylisted: impl Fn(&str) -> bool,
) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<Value>> = HashMap::new();
    for r in rows {
        let p = r
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("ollama")
            .to_string();
        if !groups.contains_key(&p) {
            order.push(p.clone());
        }
        groups.entry(p).or_default().push(r.clone());
    }
    let mut out = Vec::new();
    for p in order {
        let group = &groups[&p];
        let members: Vec<crate::discovery::FamilyMember> = group
            .iter()
            .filter_map(|r| {
                Some(crate::discovery::FamilyMember {
                    model: r.get("model")?.as_str()?.to_string(),
                    superseded_by: r
                        .get("supersededBy")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                })
            })
            .collect();
        let vis: std::collections::HashSet<String> =
            visible_models(&members, &is_denylisted).into_iter().collect();
        for r in group {
            if r.get("model")
                .and_then(Value::as_str)
                .is_some_and(|m| vis.contains(m))
            {
                out.push(r.clone());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_refresh_preserves_banked_models() {
        let home = std::env::temp_dir().join(format!("swarm-roster-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).unwrap();
        let mut errors = BTreeMap::new();
        let initial = vec![json!({ "model": "gpt-5", "provider": "codex" })];
        bank_roster_entry("codex", &initial, None, None, 1000, &home, &mut errors);
        assert!(errors.is_empty());

        let env = read_roster_envelope(&home).unwrap();
        let prior = env.providers.get("codex");
        bank_roster_entry("codex", &[], prior, None, 2000, &home, &mut errors);
        assert!(errors.get("codex").is_some_and(|m| m.contains("kept the 1 cached")));

        let after = read_roster_envelope(&home).unwrap();
        assert_eq!(roster_models(&after.providers).len(), 1);
        let _ = fs::remove_dir_all(&home);
    }
}
