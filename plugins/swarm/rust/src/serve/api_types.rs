//! Shared Rust -> TypeScript API contract generated via `ts-rs`.
//!
//! Run with `SWARM_UPDATE_TS_TYPES=1 cargo test --lib ts_bindings_are_up_to_date`
//! whenever any exported struct changes. Plain `cargo test` asserts the checked-in
//! `plugins/swarm/web/src/app/core/api/models.generated.ts` matches byte-for-byte.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use ts_rs::TS;

use crate::runlog::reader::CoverageSummary;
use crate::serve::api_types_analytics::analytics_decls;
use crate::usage::normalize::{UsageLimit, UsageSnapshot};

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TokenCounts {
    #[ts(optional, type = "number")]
    pub input: Option<u64>,
    #[ts(optional, type = "number")]
    pub output: Option<u64>,
    #[ts(optional, type = "number")]
    pub cache_read: Option<u64>,
    #[ts(optional, type = "number")]
    pub cache_creation: Option<u64>,
    #[ts(optional, type = "number")]
    pub cache_write: Option<u64>,
    #[ts(optional, type = "number")]
    pub total: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunSummary {
    pub project: String,
    pub name: String,
    #[ts(optional)]
    pub group: Option<String>,
    #[ts(optional)]
    pub group_label: Option<String>,
    pub active: bool,
    #[ts(optional)]
    pub aborted: Option<bool>,
    #[ts(optional)]
    pub stopped: Option<bool>,
    #[ts(type = "number")]
    pub started_ms: i64,
    #[ts(type = "number")]
    pub mtime_ms: i64,
    #[ts(optional, type = "number | null")]
    pub finished_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub aborted_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub stopped_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub duration_ms: Option<i64>,
    #[ts(type = "Record<string, number>")]
    pub by_state: HashMap<String, u64>,
    #[ts(optional, type = "number")]
    pub leaves: Option<u64>,
    #[ts(optional, type = "number")]
    pub total: Option<u64>,
    #[ts(optional, type = "number")]
    pub waves: Option<u64>,
    #[ts(optional, type = "number | TokenCounts | null")]
    pub tokens: Option<Value>,
    #[ts(optional)]
    pub cost_text: Option<String>,
    #[ts(optional)]
    pub providers: Option<Vec<String>>,
    #[ts(optional, type = "Record<string, number>")]
    pub provider_tokens: Option<HashMap<String, u64>>,
    #[ts(optional)]
    pub providers_running: Option<Vec<String>>,
    #[ts(optional)]
    pub quiet: Option<bool>,
    #[ts(optional, type = "number | null")]
    pub quiet_max_secs: Option<i64>,
    #[ts(optional)]
    pub has_digest: Option<bool>,
    #[ts(optional)]
    pub has_report: Option<bool>,
    #[ts(optional)]
    pub root_label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunsResponse {
    pub runs: Vec<RunSummary>,
    #[ts(type = "Record<string, number>")]
    pub finished_totals: HashMap<String, u64>,
    #[ts(type = "number")]
    pub clock_ms: u64,
    #[ts(type = "number")]
    pub ui_poll_ms: u64,
    #[ts(type = "number")]
    pub usage_poll_ms: u64,
    #[ts(type = "number")]
    pub stats_poll_ms: u64,
    pub grading: bool,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskRow {
    pub id: String,
    pub state: String,
    #[ts(optional)]
    pub kind: Option<String>,
    #[ts(optional)]
    pub provider: Option<String>,
    #[ts(optional)]
    pub runner: Option<String>,
    #[ts(optional)]
    pub model: Option<String>,
    #[ts(optional, type = "number")]
    pub depth: Option<u64>,
    #[ts(optional)]
    pub after: Option<Vec<String>>,
    #[ts(optional)]
    pub depends_on: Option<Vec<String>>,
    #[ts(optional)]
    pub feeds: Option<Vec<String>>,
    #[ts(optional)]
    pub for_each: Option<bool>,
    #[ts(optional)]
    pub no_split: Option<bool>,
    #[ts(optional, type = "number | null")]
    pub started_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub finished_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub duration_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub last_event_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub quiet_ms: Option<i64>,
    #[ts(optional)]
    pub quiet: Option<bool>,
    #[ts(optional, type = "number | TokenCounts | null")]
    pub tokens: Option<Value>,
    #[ts(optional)]
    pub cost_text: Option<String>,
    #[ts(optional, type = "number")]
    pub num_turns: Option<u64>,
    #[ts(optional, type = "number")]
    pub turns: Option<u64>,
    #[ts(optional)]
    pub activity: Option<String>,
    #[ts(optional)]
    pub summary: Option<String>,
    #[ts(optional)]
    pub error: Option<String>,
    #[ts(optional)]
    pub parent: Option<String>,
    #[ts(optional)]
    pub coverage: Option<CoverageSummary>,
    #[ts(optional)]
    pub missing: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunTotals {
    #[ts(optional, type = "Record<string, number>")]
    pub by_state: Option<HashMap<String, u64>>,
    #[ts(optional, type = "number | TokenCounts")]
    pub tokens: Option<Value>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunDetail {
    pub project: String,
    pub name: String,
    #[ts(optional)]
    pub group_label: Option<String>,
    #[ts(optional)]
    pub cost_text: Option<String>,
    #[ts(type = "number")]
    pub started_ms: i64,
    #[ts(optional, type = "number | null")]
    pub finished_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub aborted_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub stopped_ms: Option<i64>,
    #[ts(optional, type = "number | null")]
    pub duration_ms: Option<i64>,
    #[ts(optional)]
    pub digest_path: Option<String>,
    #[ts(optional)]
    pub report_path: Option<String>,
    #[ts(optional)]
    pub report_html_path: Option<String>,
    pub tasks: Vec<TaskRow>,
    #[ts(optional)]
    pub totals: Option<RunTotals>,
    #[ts(optional, type = "Record<string, number>")]
    pub by_state: Option<HashMap<String, u64>>,
    #[ts(optional, type = "number | TokenCounts")]
    pub tokens: Option<Value>,
    #[ts(optional, type = "number")]
    pub quiet_warn_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LeafCitations {
    #[ts(optional, type = "number")]
    pub checked: Option<u64>,
    #[ts(optional, type = "number")]
    pub drifted: Option<u64>,
    #[ts(optional, type = "number")]
    pub refuted: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LeafDetail {
    pub id: String,
    #[ts(optional)]
    pub authored: Option<bool>,
    #[ts(optional)]
    pub prompt: Option<String>,
    #[ts(optional, type = "unknown")]
    pub output: Option<Value>,
    #[ts(optional, type = "unknown")]
    pub output_json: Option<Value>,
    #[ts(optional)]
    pub text: Option<String>,
    #[ts(optional)]
    pub error: Option<String>,
    #[ts(optional)]
    pub cost_text: Option<String>,
    #[ts(optional)]
    pub tokens: Option<TokenCounts>,
    #[ts(optional, type = "number")]
    pub turns: Option<u64>,
    #[ts(optional, type = "number")]
    pub num_turns: Option<u64>,
    #[ts(optional, type = "LeafCitations | string[]")]
    pub citations: Option<Value>,
    #[ts(optional)]
    pub files: Option<Vec<String>>,
    #[ts(optional)]
    pub superseded: Option<bool>,
}

/// The page a run brings, and the tasks it reads.
#[derive(Debug, Clone, Serialize, TS)]
pub struct RunTemplate {
    pub title: String,
    pub html: String,
    pub reads: Vec<String>,
}

/// What one agent left behind: its answer as stored, text or JSON, or why there is none.
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LeafAnswer {
    pub ok: bool,
    #[ts(type = "unknown")]
    pub output: Value,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, TS)]
pub struct RunAnswers {
    #[ts(type = "Record<string, LeafAnswer>")]
    pub answers: HashMap<String, LeafAnswer>,
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageResponse {
    pub usages: Vec<UsageSnapshot>,
    #[ts(type = "Record<string, string>")]
    pub errors: HashMap<String, String>,
}

pub fn render_ts_bindings() -> String {
    let header = "\
// AUTO-GENERATED from Rust via ts-rs (`serve::api_types`). Do not edit by hand.\n\
// Regenerate: SWARM_UPDATE_TS_TYPES=1 cargo test --manifest-path plugins/swarm/rust/Cargo.toml --lib ts_bindings_are_up_to_date\n\n";
    let mut decls = vec![
        TokenCounts::decl(),
        CoverageSummary::decl(),
        RunSummary::decl(),
        RunsResponse::decl(),
        TaskRow::decl(),
        RunTotals::decl(),
        RunDetail::decl(),
        LeafCitations::decl(),
        LeafDetail::decl(),
        RunTemplate::decl(),
        LeafAnswer::decl(),
        RunAnswers::decl(),
        UsageLimit::decl(),
        UsageSnapshot::decl(),
        UsageResponse::decl(),
    ];
    decls.extend(analytics_decls());
    let body = decls
        .iter()
        .map(|d| format!("export {d}"))
        .collect::<Vec<_>>()
        .join("\n\n");
    format!("{header}{body}\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn generated_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../web/src/app/core/api/models.generated.ts")
    }

    #[test]
    fn ts_bindings_are_up_to_date() {
        let rendered = render_ts_bindings();
        let path = generated_path();
        if std::env::var("SWARM_UPDATE_TS_TYPES").as_deref() == Ok("1") {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&path, &rendered).unwrap();
            return;
        }
        let existing = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("missing {}: {e} — run with SWARM_UPDATE_TS_TYPES=1", path.display()))
            .replace("\r\n", "\n");
        assert_eq!(
            existing, rendered,
            "TypeScript API contract drifted from Rust structs — regenerate with SWARM_UPDATE_TS_TYPES=1 cargo test --lib ts_bindings_are_up_to_date"
        );
    }

    #[test]
    fn coverage_summary_computes_warning_strings_on_incomplete_only() {
        let inc = CoverageSummary::from_value(&serde_json::json!({
            "status": "incomplete",
            "required": 19,
            "read": 0,
            "missed": ["a.rs"]
        }));
        assert_eq!(inc.warning.as_deref(), Some("read 0 of 19 required files"));
        assert_eq!(inc.short_warning.as_deref(), Some("0/19"));

        let ok = CoverageSummary::from_value(&serde_json::json!({
            "status": "complete",
            "required": 5,
            "read": 5
        }));
        assert_eq!(ok.warning, None);
        assert_eq!(ok.short_warning, None);
    }
}
