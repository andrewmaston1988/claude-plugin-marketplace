use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;

use crate::git::git;
use crate::governance::{GovernanceIo, check_governance};
use crate::model_identity::check_model_identity;
use crate::models::{declared_efforts, effort_for, validate_effort};
use crate::provider::{ProviderKind, check_denylist, resolve_provider_identity};
use crate::providers::provider_config;
use crate::usage::UsageSnapshot;
use crate::usage::render::{format_reset_time, provenance_banner};

pub fn checkout_toplevel(cwd: &Path) -> Option<String> {
    let r = git(&["rev-parse", "--show-toplevel"], cwd);
    let s = r.stdout.trim();
    (r.status == Some(0) && !s.is_empty()).then(|| s.to_string())
}

pub fn runner_can_edit_task(t: &Value) -> Option<bool> {
    t.get("provider")
        .and_then(Value::as_str)
        .and_then(ProviderKind::parse)
        .and_then(ProviderKind::can_edit_files)
}

pub fn check_headroom(
    provider: &str,
    model: &str,
    label: &str,
    headroom: Option<&UsageSnapshot>,
    errors: &mut Vec<String>,
    warnings: &mut Vec<String>,
    defended_by: Option<(&str, &str)>,
) {
    if provider != "ollama" {
        return;
    }
    let Some(h) = headroom else {
        return;
    };
    let now = crate::clock::now_ms();
    if h.state == "exhausted" && h.provenance == "live" {
        let weekly = h
            .limits
            .iter()
            .find(|l| l.kind == "weekly")
            .or_else(|| h.limits.first());
        let resets_raw = weekly.and_then(|l| l.resets_at.as_deref());
        let resets = format_reset_time(resets_raw)
            .or_else(|| resets_raw.map(str::to_string))
            .unwrap_or_default();
        let pct = weekly.map(|l| l.percent.round() as i64).unwrap_or(100);
        if let Some((fp, fm)) = defended_by.filter(|(fp, _)| *fp != "ollama") {
            warnings.push(format!(
                "{label}: ':cloud' weekly allowance is exhausted ({pct}%, resets {resets}) — runs on its fallback {fp}/{fm}"
            ));
            return;
        }
        errors.push(format!(
            "{label}: seats ':cloud' model '{model}', but the weekly allowance is exhausted ({pct}%, resets {resets}) — every :cloud leaf will park in `quota`. Recast these leaves onto Claude tiers, or re-run after the reset."
        ));
        return;
    }
    let banner = provenance_banner(h, now);
    if !banner.is_empty() {
        let warning = format!(
            "the weekly-allowance figure for :cloud seats is not live — {}",
            banner.join(" ")
        );
        if !warnings.contains(&warning) {
            warnings.push(warning);
        }
    }
}

pub struct LeafSeatResolution {
    pub provider: Option<ProviderKind>,
    pub fallback_provider: Option<ProviderKind>,
    pub resolved_effort: Option<String>,
}

#[allow(clippy::too_many_arguments)]
pub fn validate_leaf_seats(
    t: &Value,
    l: &str,
    original_cwd_str: &str,
    cfg: &Value,
    env: &HashMap<String, String>,
    cache: &[Value],
    headroom: Option<&UsageSnapshot>,
    catalog_fetched_at: Option<i64>,
    gov_io: &GovernanceIo<'_>,
    errors: &mut Vec<String>,
    warnings: &mut Vec<String>,
) -> LeafSeatResolution {
    let mut provider: Option<ProviderKind> = None;
    let mut fallback_provider: Option<ProviderKind> = None;
    let mut resolved_effort: Option<String> = None;
    let now = crate::clock::now_ms();

    match resolve_provider_identity(t, cfg, false) {
        Ok(ident) => {
            for p in ident.provider.validate_task(t, env, None) {
                errors.push(format!("{l}: {p}"));
            }
            provider = Some(ident.provider);
            check_model_identity(
                &ident.model,
                ident.provider.id(),
                cache,
                catalog_fetched_at,
                l,
                now,
                errors,
                warnings,
            );
            let decl = declared_efforts(&ident.model, ident.provider.id(), cache);
            let eff = effort_for(t, decl.as_ref());
            validate_effort(
                &ident.model,
                ident.provider.id(),
                Some(&eff),
                decl.as_ref(),
                l,
                errors,
            );
            resolved_effort = Some(eff);
        }
        Err(e) => errors.push(format!("{l}: {e}")),
    }

    let model = t.get("model").and_then(Value::as_str).unwrap_or("");
    if t.get("contextWindow").and_then(Value::as_str) == Some("1m")
        && provider == Some(ProviderKind::Ollama)
        && provider_config(cfg, "ollama")
            .get("mode")
            .and_then(Value::as_str)
            == Some("launch")
    {
        errors.push(format!(
            "{l}: contextWindow \"1m\" is unsupported with Ollama launch mode because the launcher rejects [1m] model names — use env mode or remove contextWindow"
        ));
    }
    if t.get("contextWindow").is_some() && provider == Some(ProviderKind::Codex) {
        errors.push(format!(
            "{l}: Codex tasks do not support contextWindow; \"1m\" is a Claude CLI model-name suffix"
        ));
    }
    if let Some(p) = provider {
        check_governance(p.id(), model, original_cwd_str, l, cfg, errors, gov_io);
    }
    check_denylist(model, l, cfg, errors);
    if let Some(sr) = t.get("seatReason") {
        if !sr.as_str().is_some_and(|s| !s.trim().is_empty()) {
            errors.push(format!(
                "{l}: seatReason must say why this seat is used, as a non-empty string — e.g. \"seatReason\": \"cross-family verifier\""
            ));
        }
    }

    if let Some(fm_val) = t.get("fallbackModel") {
        match fm_val.as_str().filter(|s| !s.is_empty()) {
            None => errors.push(format!("{l}: fallbackModel must be a model name string")),
            Some(fm) => {
                let fb_label = format!("{l} fallback");
                if t.get("fallbackProvider").is_none() {
                    errors.push(format!(
                        "{l}: fallbackModel '{fm}' has no \"fallbackProvider\" — add it beside \"fallbackModel\", e.g. \"fallbackModel\": \"claude-haiku-4-5-20251001\", \"fallbackProvider\": \"claude\""
                    ));
                } else {
                    let fb_task = json!({ "model": fm, "provider": t["fallbackProvider"] });
                    match resolve_provider_identity(&fb_task, cfg, false) {
                        Ok(fb) => {
                            for p in fb.provider.validate_task(&fb_task, env, None) {
                                errors.push(format!("{fb_label}: {p}"));
                            }
                            fallback_provider = Some(fb.provider);
                            check_model_identity(
                                &fb.model,
                                fb.provider.id(),
                                cache,
                                catalog_fetched_at,
                                &fb_label,
                                now,
                                errors,
                                warnings,
                            );
                            if let Some(ref eff) = resolved_effort {
                                if !fb.provider.effort_in_model_id() {
                                    let fdecl = declared_efforts(fm, fb.provider.id(), cache);
                                    validate_effort(
                                        fm,
                                        fb.provider.id(),
                                        Some(eff),
                                        fdecl.as_ref(),
                                        &fb_label,
                                        errors,
                                    );
                                }
                            }
                            check_governance(
                                fb.provider.id(),
                                fm,
                                original_cwd_str,
                                &fb_label,
                                cfg,
                                errors,
                                gov_io,
                            );
                            check_headroom(
                                fb.provider.id(),
                                fm,
                                &fb_label,
                                headroom,
                                errors,
                                warnings,
                                None,
                            );
                        }
                        Err(e) => errors.push(format!("{fb_label}: {e}")),
                    }
                }
                check_denylist(fm, &fb_label, cfg, errors);
            }
        }
    } else if t.get("fallbackProvider").is_some() {
        errors.push(format!(
            "{l}: fallbackProvider without fallbackModel — remove it, or add the \"fallbackModel\" it belongs to"
        ));
    }

    if let Some(p) = provider {
        let def = fallback_provider.and_then(|fp| {
            t.get("fallbackModel")
                .and_then(Value::as_str)
                .map(|fm| (fp.id(), fm))
        });
        check_headroom(p.id(), model, l, headroom, errors, warnings, def);
    }

    LeafSeatResolution {
        provider,
        fallback_provider,
        resolved_effort,
    }
}
