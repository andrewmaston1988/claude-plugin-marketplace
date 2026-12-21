pub mod antigravity;
pub mod codex;
pub mod codex_shell;
pub mod cursor;
pub mod parse;

use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

use crate::coverage::antigravity::antigravity_range_lines;
use crate::coverage::cursor::count_lines;
use crate::paths::resolve_from;
use crate::roots::normalize_for_compare;
use crate::wsl::paths::wsl_to_win;

pub use parse::{
    parse_claude_read_calls, parse_codex_read_calls, parse_read_calls, parse_read_calls_for,
};

pub const READ_DEFAULT_LINES: usize = 2000;
const MAX_ERROR_LINES: usize = 10;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadSpan {
    pub path: String,
    pub start: usize,
    pub end: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoverageGap {
    pub path: String,
    pub ranges: Vec<(usize, usize)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoverageReport {
    pub status: &'static str,
    pub required: usize,
    pub read: usize,
    pub missed: Vec<String>,
    pub missed_items: usize,
    pub uncoverable: Vec<String>,
    pub gaps: Vec<CoverageGap>,
    pub credited_lines: usize,
}

impl CoverageReport {
    pub fn to_stamp(&self) -> Value {
        json!({
            "status": self.status,
            "required": self.required,
            "read": self.read,
            "missed": self.missed,
            "missedItems": self.missed_items,
            "uncoverable": self.uncoverable,
            "creditedLines": self.credited_lines,
        })
    }
}

pub fn merge_intervals(windows: &[(usize, usize)]) -> Vec<(usize, usize)> {
    if windows.is_empty() {
        return Vec::new();
    }
    let mut sorted = windows.to_vec();
    sorted.sort_by_key(|&(s, e)| (s, e));
    let mut out = vec![sorted[0]];
    for &(s, e) in &sorted[1..] {
        let cur = out.last_mut().unwrap();
        if s <= cur.1.saturating_add(1) {
            cur.1 = cur.1.max(e);
        } else {
            out.push((s, e));
        }
    }
    out
}

pub fn subtract_range(req: (usize, usize), merged: &[(usize, usize)]) -> Vec<(usize, usize)> {
    let (a, b) = req;
    let mut gaps = Vec::new();
    let mut cursor = a;
    for &(s, e) in merged {
        if e < cursor {
            continue;
        }
        if s > b {
            break;
        }
        if s > cursor {
            gaps.push((cursor, s.saturating_sub(1).min(b)));
        }
        cursor = cursor.max(e.saturating_add(1));
        if cursor > b {
            break;
        }
    }
    if cursor <= b {
        gaps.push((cursor, b));
    }
    gaps
}

fn parse_must_read_entries(entry: &Value) -> Vec<(String, Option<Vec<(usize, usize)>>)> {
    if let Some(s) = entry.as_str() {
        return vec![(s.to_string(), None)];
    }
    let Some(obj) = entry.as_object() else {
        return Vec::new();
    };
    let Some(path) = obj.get("path").and_then(Value::as_str) else {
        return Vec::new();
    };
    if let Some(lines) = obj.get("lines").and_then(Value::as_array) {
        let pairs: Vec<(usize, usize)> = lines
            .iter()
            .filter_map(|p| {
                let arr = p.as_array()?;
                if arr.len() >= 2 {
                    Some((arr[0].as_u64()? as usize, arr[1].as_u64()? as usize))
                } else {
                    None
                }
            })
            .collect();
        if !pairs.is_empty() {
            return vec![(path.to_string(), Some(pairs))];
        }
    }
    if let (Some(s), Some(e)) = (
        obj.get("start").and_then(Value::as_u64),
        obj.get("end").and_then(Value::as_u64),
    ) {
        return vec![(path.to_string(), Some(vec![(s as usize, e as usize)]))];
    }
    vec![(path.to_string(), None)]
}

fn coverage_path_key(p: &str) -> String {
    match wsl_to_win(p, "/mnt") {
        Some(win) => normalize_for_compare(&win),
        None => normalize_for_compare(p),
    }
}

fn expand_must_read_entries(
    must_read: &[Value],
    base_dir: &Path,
) -> Vec<(String, Option<Vec<(usize, usize)>>)> {
    let mut out = Vec::new();
    for entry in must_read {
        if let Some(idx_path) = entry.get("index").and_then(Value::as_str) {
            let lane = entry.get("lane").and_then(Value::as_u64).map(|l| l as usize);
            let full_idx = resolve_from(base_dir, idx_path);
            let idx_dir = full_idx.parent().unwrap_or(base_dir);
            if let Ok(text) = fs::read_to_string(&full_idx)
                && let Ok(val) = serde_json::from_str::<Value>(&text)
                && let Some(arr) = val
                    .get("entries")
                    .or_else(|| val.get("files"))
                    .and_then(Value::as_array)
            {
                let subset: Vec<&Value> = if let Some(lane_idx) = lane {
                    let Some(lane_indices) = val
                        .get("lanes")
                        .and_then(Value::as_array)
                        .and_then(|ls| ls.get(lane_idx))
                        .and_then(Value::as_array)
                    else {
                        out.push((format!("{idx_path} (lane {lane_idx} out of range)"), None));
                        continue;
                    };
                    lane_indices
                        .iter()
                        .filter_map(|i| i.as_u64().and_then(|idx| arr.get(idx as usize)))
                        .collect()
                } else {
                    arr.iter().collect()
                };
                for item in subset {
                    if item.get("index").is_some() {
                        let nested = item.get("index").and_then(Value::as_str).unwrap_or("nested");
                        out.push((format!("{nested} (nested index)"), None));
                        continue;
                    }
                    for (p, r) in parse_must_read_entries(item) {
                        let resolved = resolve_from(idx_dir, &p).to_string_lossy().into_owned();
                        out.push((resolved, r));
                    }
                }
                continue;
            }
            out.push((idx_path.to_string(), None));
            continue;
        }
        out.extend(parse_must_read_entries(entry));
    }
    out
}

/// Port of `computeCoverage` (`src/coverage.mjs`) supporting `Option<&[ReadSpan]>`
/// (`None` → fail-closed `status: "unparseable"`).
pub fn compute_coverage_opt(
    must_read: &[Value],
    read_spans: Option<&[ReadSpan]>,
    base_dir: &Path,
) -> CoverageReport {
    let mut by_key: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
    if let Some(spans) = read_spans {
        for s in spans {
            by_key
                .entry(coverage_path_key(&s.path))
                .or_default()
                .push((s.start.max(1), s.end.unwrap_or(usize::MAX)));
        }
    }

    let mut required = 0usize;
    let mut read_ok = 0usize;
    let mut missed = Vec::new();
    let mut uncoverable = Vec::new();
    let mut gaps = Vec::new();
    let mut missed_items = 0usize;
    let mut credited_lines = 0usize;

    for (raw_path, explicit_ranges) in expand_must_read_entries(must_read, base_dir) {
        let full = resolve_from(base_dir, &raw_path);
        let (ranges, whole) = match explicit_ranges {
            Some(rs) => {
                if !full.exists() {
                    required += 1;
                    uncoverable.push(raw_path.clone());
                    missed.push(raw_path);
                    missed_items += 1;
                    continue;
                }
                let norm: Vec<(usize, usize)> = rs
                    .into_iter()
                    .map(|(a, b)| (a.max(1), b.max(a.max(1))))
                    .collect();
                (norm, false)
            }
            None => match fs::read_to_string(&full) {
                Ok(text) => {
                    let n = count_lines(&text);
                    if n == 0 {
                        continue; // Empty file requires 0 lines
                    }
                    (vec![(1, n)], true)
                }
                Err(_) => {
                    required += 1;
                    uncoverable.push(raw_path.clone());
                    missed.push(raw_path);
                    missed_items += 1;
                    continue;
                }
            },
        };

        required += 1;
        let full_str = full.to_string_lossy().into_owned();
        if read_spans.is_none() {
            missed.push(full_str.clone());
            gaps.push(CoverageGap {
                path: full_str,
                ranges,
            });
            missed_items += 1;
            continue;
        }

        let key = coverage_path_key(&full_str);
        let merged = by_key
            .get(&key)
            .map(|w| merge_intervals(w))
            .unwrap_or_default();
        let mut uncovered = Vec::new();
        for &(a, b) in &ranges {
            let sub = subtract_range((a, b), &merged);
            let req_len = b.saturating_sub(a).saturating_add(1);
            let uncov_len: usize = sub
                .iter()
                .map(|&(ga, gb)| gb.saturating_sub(ga).saturating_add(1))
                .sum();
            credited_lines += req_len.saturating_sub(uncov_len);
            uncovered.extend(sub);
        }
        if uncovered.is_empty() {
            read_ok += 1;
        } else {
            if whole && merged.is_empty() {
                missed.push(full_str.clone());
            } else {
                for &(ga, gb) in &uncovered {
                    missed.push(format!("{full_str}:{ga}-{gb}"));
                }
            }
            gaps.push(CoverageGap {
                path: full_str,
                ranges: uncovered,
            });
            missed_items += 1;
        }
    }

    let status = if read_spans.is_none() {
        "unparseable"
    } else if missed_items == 0 {
        "complete"
    } else {
        "incomplete"
    };
    CoverageReport {
        status,
        required,
        read: read_ok,
        missed,
        missed_items,
        uncoverable,
        gaps,
        credited_lines,
    }
}

pub fn compute_coverage(
    must_read: &[Value],
    read_spans: &[ReadSpan],
    base_dir: &Path,
) -> CoverageReport {
    compute_coverage_opt(must_read, Some(read_spans), base_dir)
}

pub fn uncovered_lines(gaps: &[CoverageGap]) -> usize {
    gaps.iter()
        .flat_map(|g| g.ranges.iter())
        .map(|&(a, b)| b.saturating_sub(a).saturating_add(1))
        .sum()
}

pub fn coverage_error_lines(gaps: &[CoverageGap], runner: &str) -> Vec<String> {
    let mut lines = Vec::new();
    let mut overflow = 0usize;
    for gap in gaps {
        for &(a, b) in &gap.ranges {
            if lines.len() >= MAX_ERROR_LINES {
                let page_size = if runner == "antigravity" {
                    crate::coverage::antigravity::ANTIGRAVITY_MAX_READ_LINES
                } else {
                    READ_DEFAULT_LINES
                };
                overflow += b.saturating_sub(a) / page_size + 1;
                continue;
            }
            if runner == "antigravity" {
                for l in antigravity_range_lines(&gap.path, a, b) {
                    if lines.len() < MAX_ERROR_LINES {
                        lines.push(l);
                    } else {
                        overflow += 1;
                    }
                }
                continue;
            }
            if runner == "codex" {
                let cmd = if cfg!(windows) {
                    let s0 = a.saturating_sub(1);
                    let e0 = b.saturating_sub(1);
                    format!("@(Get-Content -LiteralPath '{}')[{s0}..{e0}]", gap.path.replace('\'', "''"))
                } else {
                    format!("sed -n '{a},{b}p' '{}'", gap.path.replace('\'', "'\\''"))
                };
                lines.push(format!("{} lines {a}-{b}: {cmd}", gap.path));
                continue;
            }
            let mut s = a;
            while s <= b {
                if lines.len() >= MAX_ERROR_LINES {
                    overflow += b.saturating_sub(s) / READ_DEFAULT_LINES + 1;
                    break;
                }
                let e = b.min(s.saturating_add(READ_DEFAULT_LINES).saturating_sub(1));
                lines.push(format!(
                    "{} lines {s}-{e}: Read offset {s} limit {}",
                    gap.path,
                    e - s + 1
                ));
                s = e.saturating_add(1);
            }
        }
    }
    if overflow > 0 {
        lines.push(format!("…and {overflow} more"));
    }
    lines
}

pub fn coverage_retry_block_for(cov: &CoverageReport, runner: &str) -> String {
    if cov.missed.is_empty() && cov.gaps.is_empty() {
        return String::new();
    }
    let how = match runner {
        "codex" => "Run the command shown for each of the following, exactly as stated, one command per call",
        "cursor" => "Call your read tool for each of the following with the path, offset and limit shown, exactly as stated",
        "antigravity" => "Call read_file for each of the following with the Path, StartLine and EndLine shown, exactly as stated",
        _ => "Read each of the following with the Read tool, exactly as stated",
    };
    let lines = if !cov.gaps.is_empty() {
        coverage_error_lines(&cov.gaps, runner)
    } else {
        cov.missed.clone()
    };
    format!(
        "You did not read everything this task requires. {how}, then give your corrected answer:\n  - {}",
        lines.join("\n  - ")
    )
}

pub fn coverage_retry_block(cov: &CoverageReport) -> String {
    coverage_retry_block_for(cov, "claude")
}

#[cfg(test)]
#[path = "coverage_tests.rs"]
mod tests;
