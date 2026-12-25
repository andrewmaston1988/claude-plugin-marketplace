//! Typed Rust -> TypeScript contracts for `/api/cost` and `/api/perf` (`ts-rs`).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use ts_rs::TS;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfCell {
    pub model: String,
    #[ts(optional)]
    pub aspect: Option<String>,
    #[ts(type = "number")]
    pub n: u64,
    #[ts(optional)]
    pub weighted: Option<f64>,
    #[ts(optional)]
    pub mean: Option<f64>,
    #[ts(optional)]
    pub wrong: Option<f64>,
    #[ts(optional)]
    pub wtds: Option<HashMap<String, f64>>,
    #[ts(optional)]
    pub pitch: Option<String>,
    #[ts(optional)]
    pub provisional: Option<bool>,
    #[ts(optional)]
    pub superseded_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ReliabilityRow {
    pub model: String,
    pub providers: Vec<String>,
    #[ts(type = "number")]
    pub total: u64,
    #[ts(optional, type = "number")]
    pub infra: Option<u64>,
    #[ts(type = "Record<string, number>")]
    pub by_outcome: HashMap<String, u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LeaderEntry {
    pub model: String,
    #[ts(optional)]
    pub weighted: Option<f64>,
    #[ts(type = "number")]
    pub n: u64,
    #[ts(optional)]
    pub provisional: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LeaderGroup {
    pub aspect: String,
    pub top: Vec<LeaderEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfOverallRow {
    pub model: String,
    #[ts(optional)]
    pub combined: Option<f64>,
    #[ts(type = "number")]
    pub n: u64,
    #[ts(optional)]
    pub wtds: Option<HashMap<String, f64>>,
    #[ts(optional)]
    pub provisional: Option<bool>,
    #[ts(optional)]
    pub superseded: Option<bool>,
    #[ts(optional)]
    pub superseded_by: Option<String>,
    #[ts(optional)]
    pub providers: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfReportAspect {
    pub aspect: String,
    #[ts(optional)]
    pub universal: Option<bool>,
    pub cells: Vec<PerfCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CostRawRow {
    pub provider: String,
    pub model: String,
    #[ts(optional)]
    pub unit: Option<String>,
    #[ts(optional)]
    pub cost_domain: Option<String>,
    #[ts(optional)]
    pub value: Option<f64>,
    #[ts(optional)]
    pub base_model: Option<String>,
    #[ts(optional)]
    pub mult: Option<f64>,
    #[ts(optional)]
    pub multiplier: Option<f64>,
    #[ts(optional)]
    pub coins: Option<f64>,
    #[ts(optional)]
    pub band: Option<String>,
    #[ts(optional)]
    pub source: Option<String>,
    #[ts(optional)]
    pub evidence: Option<String>,
    #[ts(optional)]
    pub window: Option<String>,
    #[ts(optional, type = "number")]
    pub measured_requests: Option<u64>,
    #[ts(optional, type = "number")]
    pub requests: Option<u64>,
    #[ts(optional)]
    pub unmeasured: Option<bool>,
    #[ts(optional)]
    pub superseded_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CostSectionRow {
    pub provider: String,
    pub model: String,
    pub value: Option<f64>,
    pub multiplier: Option<f64>,
    pub coins: Option<f64>,
    pub weighted: Option<f64>,
    #[ts(type = "number")]
    pub n: u64,
    pub provisional: bool,
    pub unmeasured: bool,
    pub on_frontier: bool,
    #[ts(optional)]
    pub dominated_by: Option<String>,
    #[ts(type = "number | null")]
    pub measured_requests: Option<u64>,
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CostBest {
    pub model: String,
    pub weighted: Option<f64>,
    pub multiplier: Option<f64>,
    pub coins: Option<f64>,
    pub score_pct_of_lead: Option<f64>,
    pub claim: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CostSection {
    pub provider: String,
    pub has_graded: bool,
    pub all_unmeasured: bool,
    #[ts(optional)]
    pub lead_score: Option<f64>,
    pub best: Option<CostBest>,
    pub rows: Vec<CostSectionRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CostResponse {
    #[ts(optional)]
    pub grading: Option<bool>,
    #[ts(optional, type = "number | number[]")]
    pub bands: Option<Value>,
    #[ts(optional)]
    pub cloud_suffix: Option<String>,
    #[ts(optional)]
    pub value_margin: Option<f64>,
    #[ts(optional)]
    pub rows: Option<Vec<CostRawRow>>,
    #[ts(optional)]
    pub sections: Option<Vec<CostSection>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfFilters {
    #[ts(optional)]
    pub domain: Option<String>,
    #[ts(optional)]
    pub model: Option<String>,
    #[ts(optional)]
    pub aspect: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfRank {
    #[ts(type = "number")]
    pub position: u64,
    #[ts(type = "number")]
    pub of: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfCoverageGrid {
    pub aspects: Vec<String>,
    pub models: Vec<String>,
    pub cells: Vec<PerfCell>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfViews {
    #[ts(optional)]
    pub coverage: Option<PerfCoverageGrid>,
    #[ts(optional)]
    pub reliability: Option<Vec<ReliabilityRow>>,
    #[ts(optional)]
    pub leaders: Option<Vec<LeaderGroup>>,
    #[ts(optional)]
    pub cost: Option<CostResponse>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PerfResponse {
    #[ts(optional)]
    pub grading: Option<bool>,
    pub aspects: Vec<String>,
    #[ts(optional)]
    pub domains: Option<Vec<String>>,
    #[ts(optional)]
    pub universals: Option<Vec<String>>,
    #[ts(optional, type = "number")]
    pub lines: Option<u64>,
    #[ts(optional)]
    pub prior_weight: Option<f64>,
    #[ts(optional, type = "unknown[]")]
    pub rows: Option<Vec<Value>>,
    #[ts(optional)]
    pub filters: Option<PerfFilters>,
    #[ts(optional)]
    pub overall: Option<Vec<PerfOverallRow>>,
    #[ts(optional)]
    pub report: Option<Vec<PerfReportAspect>>,
    #[ts(optional)]
    pub rank: Option<PerfRank>,
    #[ts(optional)]
    pub views: Option<PerfViews>,
}

pub fn analytics_decls() -> Vec<String> {
    vec![
        PerfCell::decl(),
        ReliabilityRow::decl(),
        LeaderEntry::decl(),
        LeaderGroup::decl(),
        PerfOverallRow::decl(),
        PerfReportAspect::decl(),
        CostRawRow::decl(),
        CostSectionRow::decl(),
        CostBest::decl(),
        CostSection::decl(),
        CostResponse::decl(),
        PerfFilters::decl(),
        PerfRank::decl(),
        PerfCoverageGrid::decl(),
        PerfViews::decl(),
        PerfResponse::decl(),
    ]
}
