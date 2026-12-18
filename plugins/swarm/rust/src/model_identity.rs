use serde_json::Value;

const CATALOG_MAX_AGE_MS: i64 = 7 * 24 * 60 * 60_000;
const CATALOG_IDS_SHOWN: usize = 5;

fn roster_ids(cache: &[Value], provider: &str) -> Vec<String> {
    let wanted = provider.to_ascii_lowercase();
    cache
        .iter()
        .filter(|row| {
            row.get("provider")
                .and_then(Value::as_str)
                .is_some_and(|p| p.eq_ignore_ascii_case(&wanted))
        })
        .filter_map(|row| row.get("model").and_then(Value::as_str).filter(|s| !s.is_empty()))
        .map(str::to_string)
        .collect()
}

fn age_text(ms: i64) -> String {
    let days = ms / (24 * 60 * 60_000);
    if days >= 1 {
        return format!("{days} day{}", if days == 1 { "" } else { "s" });
    }
    let hours = (ms / (60 * 60_000)).max(1);
    format!("{hours} hour{}", if hours == 1 { "" } else { "s" })
}

/// Port of `checkModelIdentity` (`src/model-identity.mjs:30-65`).
pub fn check_model_identity(
    model: &str,
    provider: &str,
    cache: &[Value],
    catalog_fetched_at: Option<i64>,
    label: &str,
    now_ms: i64,
    errors: &mut Vec<String>,
    warnings: &mut Vec<String>,
) {
    if model.is_empty() {
        return;
    }
    if provider == "claude" && model.ends_with("[1m]") {
        return;
    }
    let ids = roster_ids(cache, provider);
    if ids.is_empty() || ids.iter().any(|x| x == model) {
        return;
    }
    let listed = ids
        .iter()
        .take(CATALOG_IDS_SHOWN)
        .map(|x| format!("\"{x}\""))
        .collect::<Vec<_>>()
        .join(", ");

    if provider == "claude" {
        let age = catalog_fetched_at.map(|t| now_ms - t);
        if let Some(a) = age.filter(|&a| a >= 0 && a < CATALOG_MAX_AGE_MS) {
            errors.push(format!(
                "{label}: model '{model}' is not in the Claude catalog (fetched {} ago) — pick one it lists ({listed}) or fix the id; a model newer than the catalog needs a current one",
                age_text(a)
            ));
            return;
        }
        let age_desc = match age {
            None => "of unknown age".to_string(),
            Some(a) => format!("{} old", age_text(a)),
        };
        warnings.push(format!(
            "{label}: model '{model}' is not in the Claude catalog, which is {age_desc} — it may predate the model, so the seat is allowed; the catalog lists: {listed}"
        ));
        return;
    }

    if matches!(provider, "ollama" | "codex" | "cursor" | "antigravity") {
        warnings.push(format!(
            "{label}: model '{model}' is not in the banked {provider} roster — run 'swarm models' to refresh it; the seat is allowed in case the model is newer than the roster"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fresh_claude_catalog_refuses_unknown_model_while_stale_warns() {
        let cache = vec![json!({ "provider": "claude", "model": "claude-sonnet-5-5" })];
        let now = 1_800_000_000_000i64;
        let (mut errs, mut warns) = (Vec::new(), Vec::new());
        check_model_identity(
            "claude-typo",
            "claude",
            &cache,
            Some(now - 3_600_000),
            "task[a].model",
            now,
            &mut errs,
            &mut warns,
        );
        assert_eq!(errs.len(), 1);
        assert!(warns.is_empty());

        let (mut errs2, mut warns2) = (Vec::new(), Vec::new());
        check_model_identity(
            "claude-typo",
            "claude",
            &cache,
            Some(now - 10 * 86_400_000),
            "task[a].model",
            now,
            &mut errs2,
            &mut warns2,
        );
        assert!(errs2.is_empty());
        assert_eq!(warns2.len(), 1);
    }
}
