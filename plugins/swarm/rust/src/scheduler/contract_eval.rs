//! The schema, citation and coverage checks a leaf's answer must pass.

use std::path::Path;

use serde_json::Value;

use crate::citations::extract_citations;
use crate::coverage::{
    CoverageReport, compute_coverage, compute_coverage_opt, parse_read_calls, parse_read_calls_for,
};
use crate::native_schema::drop_null_optionals;
use crate::scheduler::reask::parse_json_detailed;
use crate::schema::validate_value;

#[derive(Debug, Clone)]
pub struct SchemaEval {
    pub valid: bool,
    pub parsed: Option<Value>,
    pub errors: Vec<String>,
}

/// Parse & validate a leaf's output against `returns` schema, stripping null optionals
/// emitted by strict-schema runners (`src/scheduler/leaf-contract.mjs`).
pub fn evaluate_schema(raw_output: &str, schema: &Value) -> SchemaEval {
    let parsed = parse_json_detailed(raw_output);
    let Some(val) = parsed.value else {
        return SchemaEval {
            valid: false,
            parsed: None,
            errors: vec![format!(
                "output is not valid JSON: {}",
                parsed.error.unwrap_or_else(|| "parse error".to_string())
            )],
        };
    };
    let cleaned = drop_null_optionals(&val, schema);
    let errors = validate_value(&cleaned, schema, "$");
    SchemaEval {
        valid: errors.is_empty(),
        parsed: Some(cleaned),
        errors,
    }
}

pub fn build_schema_correction(errors: &[String]) -> String {
    let bullets: Vec<String> = errors.iter().map(|e| format!("  - {e}")).collect();
    format!(
        "Your output did not match the required JSON schema:\n{}\nReturn ONLY valid JSON matching the schema.",
        bullets.join("\n")
    )
}

#[derive(Debug, Clone, Default)]
pub struct CitationEval {
    pub total: usize,
    pub verified: usize,
    pub refuted: Vec<String>,
}

/// Mechanically check every `path:line` citation in `output_json` against files under `base_dir`.
/// Refutations annotate the result and never fail the leaf on their own.
pub fn evaluate_citations(output_json: &Value, base_dir: &Path) -> CitationEval {
    let cites = extract_citations(output_json);
    let mut verified = 0usize;
    let mut refuted = Vec::new();
    for cite in &cites {
        let full = if Path::new(&cite.path).is_absolute() {
            Path::new(&cite.path).to_path_buf()
        } else {
            base_dir.join(&cite.path)
        };
        let ok = std::fs::read_to_string(&full).is_ok_and(|text| {
            let line_count = text.lines().count();
            cite.line >= 1 && cite.line <= line_count
        });
        if ok {
            verified += 1;
        } else {
            refuted.push(format!("{}:{}", cite.path, cite.line));
        }
    }
    CitationEval {
        total: cites.len(),
        verified,
        refuted,
    }
}

pub fn evaluate_coverage(must_read: &[Value], transcript: &str, base_dir: &Path) -> CoverageReport {
    let spans = parse_read_calls(transcript, base_dir);
    compute_coverage(must_read, &spans, base_dir)
}

pub fn evaluate_coverage_for(
    must_read: &[Value],
    transcript: &str,
    runner: &str,
    base_dir: &Path,
) -> CoverageReport {
    let spans = parse_read_calls_for(transcript, runner, base_dir);
    compute_coverage_opt(must_read, spans.as_deref(), base_dir)
}
