//! Shared Rust -> TypeScript API contract generated via `ts-rs`.
//!
//! Run with `SWARM_UPDATE_TS_TYPES=1 cargo test --lib ts_bindings_are_up_to_date`
//! whenever any exported struct changes. Plain `cargo test` asserts the checked-in
//! `plugins/swarm/web/src/app/core/api/models.generated.ts` matches byte-for-byte.

use serde::Serialize;
use std::collections::HashMap;
use ts_rs::TS;

use crate::runlog::reader::CoverageSummary;
use crate::usage::normalize::{UsageLimit, UsageSnapshot};

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UsageResponse {
    pub usages: Vec<UsageSnapshot>,
    pub errors: HashMap<String, String>,
}

pub fn render_ts_bindings() -> String {
    let header = "\
// AUTO-GENERATED from Rust via ts-rs (`serve::api_types`). Do not edit by hand.\n\
// Regenerate: SWARM_UPDATE_TS_TYPES=1 cargo test --manifest-path plugins/swarm/rust/Cargo.toml --lib ts_bindings_are_up_to_date\n\n";
    let decls = [
        CoverageSummary::decl(),
        UsageLimit::decl(),
        UsageSnapshot::decl(),
        UsageResponse::decl(),
    ];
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
