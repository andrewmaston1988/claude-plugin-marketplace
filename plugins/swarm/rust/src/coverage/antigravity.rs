//! Antigravity `mustRead` transcript parser (`read_file` step_update events & read caps).

use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

use crate::coverage::ReadSpan;
use crate::jsonl::parse_json_object_line;
use crate::paths::resolve_from;
use crate::roots::is_abs_or_win_drive;

pub const ANTIGRAVITY_MAX_READ_LINES: usize = 800;
pub const ANTIGRAVITY_MAX_READ_BYTES: usize = 46_080;

fn output_lines_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(\d+)\s+lines?\b").unwrap())
}

fn line_byte_sizes(path: &str) -> Option<Vec<usize>> {
    let text = fs::read_to_string(path).ok()?;
    let mut out = Vec::new();
    for line in text.split_inclusive('\n') {
        out.push(line.len());
    }
    Some(out)
}

fn cap_read_end(start: usize, requested_end: usize, sizes: Option<&[usize]>) -> usize {
    let line_capped = requested_end.min(start.saturating_add(ANTIGRAVITY_MAX_READ_LINES).saturating_sub(1));
    let Some(sizes) = sizes else {
        return line_capped;
    };
    let max_end = line_capped.min(sizes.len());
    let mut bytes = 0usize;
    let mut last = start.saturating_sub(1);
    for line in start..=max_end {
        let sz = sizes.get(line - 1).copied().unwrap_or(0);
        if last >= start && bytes.saturating_add(sz) > ANTIGRAVITY_MAX_READ_BYTES {
            break;
        }
        bytes += sz;
        last = line;
    }
    last
}

/// Parse Antigravity JSONL transcript for completed, error-free `read_file` tool steps.
/// Returns `None` if no `init` / `step_update` / `result` event was seen (`unparseable`).
pub fn parse_antigravity_read_calls(transcript: &str, base_dir: &Path) -> Option<Vec<ReadSpan>> {
    let mut reads = Vec::new();
    let mut size_cache: HashMap<String, Option<Vec<usize>>> = HashMap::new();
    let mut saw_start = false;
    for raw in transcript.lines() {
        let Some(evt) = parse_json_object_line(raw) else {
            continue;
        };
        let ev = evt.get("event").and_then(Value::as_str);
        if matches!(ev, Some("init" | "step_update" | "result")) {
            saw_start = true;
        }
        if ev != Some("step_update") {
            continue;
        }
        let Some(su) = evt.get("step_update") else {
            continue;
        };
        if su.get("step_type").and_then(Value::as_str) != Some("tool")
            || su.get("tool_name").and_then(Value::as_str) != Some("read_file")
            || su.get("state").and_then(Value::as_str) != Some("DONE")
        {
            continue;
        }
        let Some(info) = su.get("tool_info") else {
            continue;
        };
        if info.get("error").is_some_and(|v| !v.is_null() && v != &Value::Bool(false) && v != &Value::String(String::new())) {
            continue;
        }
        let Some(params) = info.get("parameters").and_then(Value::as_object) else {
            continue;
        };
        let Some(raw_path) = params
            .get("Path")
            .or_else(|| params.get("path"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let file = if is_abs_or_win_drive(raw_path) {
            raw_path.to_string()
        } else {
            resolve_from(base_dir, raw_path).to_string_lossy().into_owned()
        };
        let start = params
            .get("StartLine")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .unwrap_or(1)
            .max(1) as usize;
        let explicit_end = params
            .get("EndLine")
            .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
            .map(|v| v as usize)
            .filter(|&e| e >= start);
        let requested_end = match explicit_end {
            Some(e) => e,
            None => {
                let out_str = info.get("output").and_then(Value::as_str).unwrap_or("");
                output_lines_re()
                    .captures(out_str)
                    .and_then(|c| c[1].parse::<usize>().ok())
                    .filter(|&n| n > 0)
                    .map(|n| start.saturating_add(n).saturating_sub(1))
                    .unwrap_or_else(|| start.saturating_add(ANTIGRAVITY_MAX_READ_LINES).saturating_sub(1))
            }
        };
        if requested_end < start {
            continue;
        }
        let sizes = size_cache
            .entry(file.clone())
            .or_insert_with(|| line_byte_sizes(&file))
            .as_deref();
        let end = cap_read_end(start, requested_end, sizes);
        if end >= start {
            reads.push(ReadSpan {
                path: file,
                start,
                end: Some(end),
            });
        }
    }
    saw_start.then_some(reads)
}

/// Split `[a, b]` into `read_file` retry pages respecting both 800-line and 46,080-byte caps.
pub fn antigravity_range_lines(path: &str, a: usize, b: usize) -> Vec<String> {
    let sizes = line_byte_sizes(path);
    let mut out = Vec::new();
    let mut start = a;
    while start <= b {
        let mut end = b.min(start.saturating_add(ANTIGRAVITY_MAX_READ_LINES).saturating_sub(1));
        if let Some(ref szs) = sizes {
            let mut bytes = 0usize;
            let mut fit = start.saturating_sub(1);
            for line in start..=end {
                let sz = szs.get(line - 1).copied().unwrap_or(0);
                if fit >= start && bytes.saturating_add(sz) > ANTIGRAVITY_MAX_READ_BYTES {
                    break;
                }
                bytes += sz;
                fit = line;
            }
            end = start.max(fit);
        }
        out.push(format!(
            "{path} lines {start}-{end}: read_file Path \"{path}\" StartLine {start} EndLine {end}"
        ));
        start = end.saturating_add(1);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coverage::parse_read_calls_for;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn antigravity_coverage_respects_done_error_800_line_and_46080_byte_caps() {
        let tmp = swarm_temp_dir("cov-agy-").unwrap();
        let long_file = tmp.join("long.txt");
        fs::write(&long_file, "a\n".repeat(1200)).unwrap();
        let dense_file = tmp.join("dense.txt");
        fs::write(&dense_file, format!("{}\n", "x".repeat(999)).repeat(100)).unwrap();

        let lf = long_file.to_string_lossy().into_owned();
        let df = dense_file.to_string_lossy().into_owned();

        let tx = [
            json!({"event":"init"}).to_string(),
            json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"ACTIVE","tool_info":{"parameters":{"Path":lf}}}}).to_string(),
            json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"DONE","tool_info":{"error":"not found","parameters":{"Path":lf}}}}).to_string(),
            json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"DONE","tool_info":{"output":"1200 lines, 2400 bytes","parameters":{"Path":lf}}}}).to_string(),
            json!({"event":"step_update","step_update":{"step_type":"tool","tool_name":"read_file","state":"DONE","tool_info":{"output":"100 lines, 100000 bytes","parameters":{"Path":df}}}}).to_string(),
        ].join("\n");

        let spans = parse_read_calls_for(&tx, "antigravity", &tmp).unwrap();
        assert_eq!(spans.len(), 2);
        assert_eq!(spans[0].start, 1);
        assert_eq!(spans[0].end, Some(ANTIGRAVITY_MAX_READ_LINES));
        assert_eq!(spans[1].start, 1);
        assert_eq!(spans[1].end, Some(ANTIGRAVITY_MAX_READ_BYTES / 1000));

        let pages_long = antigravity_range_lines(&lf, 1, 1200);
        assert_eq!(pages_long.len(), 2);
        assert!(pages_long[0].contains("StartLine 1 EndLine 800"));
        assert!(pages_long[1].contains("StartLine 801 EndLine 1200"));

        let pages_dense = antigravity_range_lines(&df, 1, 100);
        assert!(pages_dense.len() >= 3);
        assert!(parse_read_calls_for("garbage", "antigravity", &tmp).is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn antigravity_startline_gt_1_without_endline_and_oversized_single_line() {
        let tmp = swarm_temp_dir("cov-agy2-").unwrap();
        let f = tmp.join("long.txt");
        fs::write(&f, "line\n".repeat(600)).unwrap();
        let fp = f.to_string_lossy().into_owned();

        let tx = [
            json!({"event":"init"}).to_string(),
            json!({"event":"step_update","step_update":{
                "step_type":"tool","tool_name":"read_file","state":"DONE",
                "tool_info":{"output":"20 lines, 100 bytes","parameters":{"Path":fp,"StartLine":500}}
            }}).to_string(),
        ].join("\n");
        let spans = parse_read_calls_for(&tx, "antigravity", &tmp).unwrap();
        assert_eq!(spans.len(), 1);
        assert_eq!((spans[0].start, spans[0].end), (500, Some(519)));

        let huge = tmp.join("huge.txt");
        fs::write(&huge, format!("{}\n", "x".repeat(50_000))).unwrap();
        let hp = huge.to_string_lossy().into_owned();
        let tx_huge = [
            json!({"event":"init"}).to_string(),
            json!({"event":"step_update","step_update":{
                "step_type":"tool","tool_name":"read_file","state":"DONE",
                "tool_info":{"output":"1 lines, 50001 bytes","parameters":{"Path":hp,"StartLine":1}}
            }}).to_string(),
        ].join("\n");
        let spans_huge = parse_read_calls_for(&tx_huge, "antigravity", &tmp).unwrap();
        assert_eq!(spans_huge.len(), 1);
        assert_eq!((spans_huge[0].start, spans_huge[0].end), (1, Some(1)));

        let _ = fs::remove_dir_all(&tmp);
    }
}
