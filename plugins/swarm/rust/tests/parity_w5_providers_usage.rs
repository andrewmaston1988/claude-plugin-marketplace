//! Wave 5 parity tests — Providers, Usage, Cost, Aspects & Models.
//! Ported from `0.4.1:plugins/swarm/tests/{cursor-usage,cursor-cookie,ollama-usage,aspects,models,usage-exhausted-limit}.test.mjs`.

use serde_json::json;
use std::fs;

use swarm::aspects::{ASPECTS, CAPABILITY, GRADED_OUTCOMES, INFRA_OUTCOMES, OUTCOMES, UNIVERSAL};
use swarm::cli::usage_live::parse_ollama_settings_html;
use swarm::cli::usage_providers::{parse_cursor_current_period, save_cursor_cookie};
use swarm::models::{declared_efforts, is_valid_effort};
use swarm::temp_dir::swarm_temp_dir;
use swarm::usage::normalize::{UsageLimit, none_snapshot};
use swarm::usage::render::notable_lines;

#[test]
fn cursor_current_period_preserves_float_precision_and_cookie_validation() {
    let raw = json!({
        "planUsage": { "totalPercentUsed": 42.75 },
        "billingCycleEnd": 1_800_000_000_000_u64
    });
    let (pct, resets) = parse_cursor_current_period(&raw).expect("parsed cursor period");
    assert!(
        (pct - 42.75).abs() < 1e-9,
        "parse_cursor_current_period must preserve float precision (42.75), got {pct}"
    );
    assert!(resets.contains("2027-"));

    let tmp = swarm_temp_dir("parity-w5-cookie-").unwrap();
    let cpath = tmp.join("cursor-cookie.txt");
    assert!(save_cursor_cookie(&cpath, "other=1").is_err(), "missing cursor-csrf-token must fail");
    assert!(!cpath.exists(), "failed cookie save must not write file");

    save_cursor_cookie(&cpath, "Cookie: cursor-csrf-token=abc123; sid=xyz").unwrap();
    let saved = fs::read_to_string(&cpath).unwrap();
    assert_eq!(saved.trim(), "cursor-csrf-token=abc123; sid=xyz");
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn ollama_settings_html_parses_resets_and_per_bar_model_segments() {
    let html = r#"
      <section aria-label="Session usage">
        <span>Session usage</span>
        <span>35.5%</span>
        <span data-time="2026-12-21T06:00:00Z">Resets in 4h</span>
      </section>
      <section aria-label="Weekly usage">
        <span>Weekly usage</span>
        <span>62.0%</span>
        <span data-time="2026-12-27T00:00:00Z">Resets in 6d</span>
        <div data-usage-segment data-model="minimax-m2.5:cloud" data-pct="60"></div>
        <div data-usage-segment data-model="deepseek-v3.2:cloud" data-pct="40"></div>
      </section>
    "#;
    let parsed = parse_ollama_settings_html(html).expect("parsed ollama html");
    assert_eq!(parsed["sessionPctUsed"], json!(35.5));
    assert_eq!(parsed["weeklyPctUsed"], json!(62.0));
    assert_eq!(
        parsed["sessionResetsAt"],
        json!("2026-12-21T06:00:00Z"),
        "must extract sessionResetsAt from data-time"
    );
    assert_eq!(
        parsed["weeklyResetsAt"],
        json!("2026-12-27T00:00:00Z"),
        "must extract weeklyResetsAt from data-time"
    );
    let models = parsed["weeklyModels"]
        .as_object()
        .expect("must extract weeklyModels from data-usage-segment");
    assert_eq!(models.get("minimax-m2.5:cloud"), Some(&json!(60.0)));
    assert_eq!(models.get("deepseek-v3.2:cloud"), Some(&json!(40.0)));
}

#[test]
fn aspects_outcomes_and_models_effort_pins() {
    assert_eq!(UNIVERSAL.len(), 4);
    assert_eq!(CAPABILITY.len(), 7);
    assert_eq!(ASPECTS.len(), 11);
    assert_eq!(OUTCOMES.len(), 9);
    assert_eq!(INFRA_OUTCOMES.len(), 3);
    assert_eq!(GRADED_OUTCOMES.len(), 2);
    for inf in INFRA_OUTCOMES {
        assert!(!GRADED_OUTCOMES.contains(inf), "INFRA and GRADED must be disjoint");
    }

    let cache = vec![json!({
        "provider": "claude",
        "model": "claude-sonnet-4-5",
        "efforts": ["low", "medium", "high"]
    })];
    let decl = declared_efforts("claude-sonnet-4-5", "claude", &cache);
    assert!(is_valid_effort(Some("high"), decl.as_ref()));
    assert!(!is_valid_effort(Some("max"), decl.as_ref()));
    let unk = declared_efforts("unknown-model", "claude", &cache);
    assert!(is_valid_effort(Some("max"), unk.as_ref()));
}

#[test]
fn usage_notable_lines_prefers_account_wide_session_over_scoped_weekly() {
    let mut snap = none_snapshot("claude", "claude-oauth-usage");
    snap.state = "exhausted".into();
    snap.provenance = "live".into();
    snap.fetched_at = Some(1_797_800_000_000);
    snap.limits = vec![
        UsageLimit {
            kind: "weekly".into(),
            percent: 100.0,
            resets_at: Some("2026-12-27T00:00:00Z".into()),
            scope: Some("Opus".into()),
            window: None,
        },
        UsageLimit {
            kind: "session".into(),
            percent: 100.0,
            resets_at: Some("2026-12-21T06:00:00Z".into()),
            scope: None,
            window: None,
        },
    ];
    let lines = notable_lines(&[snap], 1_797_800_000_000);
    assert!(!lines.is_empty());
    assert!(
        lines[0].to_ascii_lowercase().contains("session"),
        "account-wide session exhaustion must take precedence over scoped weekly; got: {lines:?}"
    );
}
