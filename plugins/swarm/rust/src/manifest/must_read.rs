use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use super::relations::find_template_refs;
use crate::json::{as_int, to_string_js};
use crate::paths::resolve_from;

pub const MUST_READ_MAX_ENTRIES: usize = 500;
const KNOWN_MUST_READ_KEYS: &[&str] = &["path", "lines", "index", "lane"];
pub const TRANSCRIPT_RUNNERS: &[&str] = &["claude", "codex", "cursor", "antigravity"];

/// Port of `validateMustRead` (`src/manifest-must-read.mjs:15-87`).
pub fn validate_must_read(
    raw_tasks: &[Value],
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
) {
    for t in raw_tasks {
        let Some(mr) = t.get("mustRead") else {
            continue;
        };
        let l = label(t);
        if t.get("compute").is_some() || t.get("integrate").is_some() {
            errors.push(format!("{l}: mustRead needs a leaf — this node spawns none"));
            continue;
        }
        if t.get("manifest").is_some() {
            continue;
        }
        let Some(arr) = mr.as_array() else {
            errors.push(format!(
                "{l}: mustRead must be an array of entries — e.g. [\"src/a.mjs\", {{\"path\": \"b.mjs\", \"lines\": [[1, 200]]}}]"
            ));
            continue;
        };
        if arr.is_empty() {
            errors.push(format!(
                "{l}: mustRead is empty — it would prove nothing yet read as complete; list the files the leaf must Read, or drop the field"
            ));
            continue;
        }
        if arr.len() > MUST_READ_MAX_ENTRIES {
            errors.push(format!(
                "{l}: mustRead has {} entries, over the {MUST_READ_MAX_ENTRIES} limit — declare an index entry ({{\"index\": \"<path>\"}}) the engine expands at check time instead",
                arr.len()
            ));
        }
        let deps: HashSet<&str> = t
            .get("after")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();

        let check_template = |s: &str, what: &str, errs: &mut Vec<String>| {
            for (whole, kind, id) in find_template_refs(s) {
                if kind != "resultPath" {
                    errs.push(format!(
                        "{l}: only {{{{resultPath:<id>}}}} is substituted in mustRead — '{whole}' is not honoured"
                    ));
                } else if !deps.contains(id.as_str()) {
                    errs.push(format!(
                        "{l}: mustRead {what} references {{{{resultPath:{id}}}}} but '{id}' is not a declared dependency — add '{id}' to after"
                    ));
                }
            }
        };

        let check_lines = |lines: &Value, errs: &mut Vec<String>| {
            let Some(pairs) = lines.as_array() else {
                errs.push(format!(
                    "{l}: mustRead lines must be an array of [start, end] integer pairs"
                ));
                return;
            };
            for pair in pairs {
                let ok_pair = pair.as_array().and_then(|p| {
                    if p.len() == 2 {
                        Some((as_int(&p[0])?, as_int(&p[1])?))
                    } else {
                        None
                    }
                });
                match ok_pair {
                    None => errs.push(format!(
                        "{l}: mustRead lines must be [start, end] integer pairs (got {})",
                        to_string_js(pair)
                    )),
                    Some((a, b)) if a > b => {
                        errs.push(format!("{l}: mustRead range [{a}, {b}] has start > end"));
                    }
                    _ => {}
                }
            }
        };

        for entry in arr {
            if let Some(s) = entry.as_str() {
                if s.is_empty() {
                    errors.push(format!("{l}: mustRead path must be a non-empty string"));
                } else {
                    check_template(s, "path", errors);
                }
                continue;
            }
            let Some(obj) = entry.as_object() else {
                errors.push(format!(
                    "{l}: mustRead entry must be a string path or a {{path}}/{{index}} object (got {})",
                    to_string_js(entry)
                ));
                continue;
            };
            for k in obj.keys() {
                if !KNOWN_MUST_READ_KEYS.contains(&k.as_str()) {
                    errors.push(format!(
                        "{l}: unknown key '{k}' in mustRead entry — known keys: {}",
                        KNOWN_MUST_READ_KEYS.join(", ")
                    ));
                }
            }
            let has_path = obj.contains_key("path");
            let has_index = obj.contains_key("index");
            if has_path && has_index {
                errors.push(format!(
                    "{l}: a mustRead entry has both path and index — use one"
                ));
            } else if let Some(p) = obj.get("path") {
                match p.as_str() {
                    Some(s) if !s.is_empty() => check_template(s, "path", errors),
                    _ => errors.push(format!("{l}: mustRead path must be a non-empty string")),
                }
                if let Some(lines) = obj.get("lines") {
                    check_lines(lines, errors);
                }
            } else if let Some(idx) = obj.get("index") {
                match idx.as_str() {
                    Some(s) if !s.is_empty() => check_template(s, "index", errors),
                    _ => errors.push(format!(
                        "{l}: mustRead index must be a non-empty path string"
                    )),
                }
                if let Some(lane) = obj.get("lane") {
                    if !as_int(lane).is_some_and(|n| n >= 0) {
                        errors.push(format!(
                            "{l}: mustRead lane must be a non-negative integer (got {})",
                            to_string_js(lane)
                        ));
                    }
                }
            } else {
                errors.push(format!(
                    "{l}: a mustRead entry must name a path or an index"
                ));
            }
        }
    }
}

/// Port of `validateMustReadRunners` + `validateResultPathReads` (`src/manifest-must-read.mjs:94-139`).
pub fn validate_must_read_runners(
    tasks: &[Value],
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
    transcript_runner: &dyn Fn(&Value) -> String,
) {
    for t in tasks {
        if t.get("mustRead").and_then(Value::as_array).is_none() {
            continue;
        }
        let runner = transcript_runner(t);
        if !TRANSCRIPT_RUNNERS.contains(&runner.as_str()) {
            errors.push(format!(
                "{}: mustRead is checked from the leaf's own transcript; runner '{runner}' is not supported — run this task on a Claude, :cloud, Codex, Cursor or Antigravity model, or drop mustRead",
                label(t)
            ));
        }
    }
    validate_result_path_reads(tasks, errors, label, transcript_runner);
}

pub fn validate_result_path_reads(
    tasks: &[Value],
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
    transcript_runner: &dyn Fn(&Value) -> String,
) {
    for t in tasks {
        let Some(prompt) = t.get("prompt").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        if t.get("compute").is_some()
            || t.get("integrate").is_some()
            || t.get("manifest").is_some()
        {
            continue;
        }
        if !TRANSCRIPT_RUNNERS.contains(&transcript_runner(t).as_str()) {
            continue;
        }
        let mut handed: Vec<String> = Vec::new();
        for (_, kind, id) in find_template_refs(prompt) {
            if kind == "resultPath" && !handed.contains(&id) {
                handed.push(id);
            }
        }
        if handed.is_empty() {
            continue;
        }
        let mr = t.get("mustRead").and_then(Value::as_array);
        if mr.is_some_and(|arr| {
            arr.iter()
                .any(|e| e.as_object().is_some_and(|o| o.contains_key("index")))
        }) {
            continue;
        }
        let mut covered: HashSet<String> = HashSet::new();
        if let Some(arr) = mr {
            for entry in arr {
                let s = entry.as_str().or_else(|| {
                    entry
                        .as_object()
                        .and_then(|o| o.get("path"))
                        .and_then(Value::as_str)
                });
                if let Some(s) = s {
                    for (_, kind, id) in find_template_refs(s) {
                        if kind == "resultPath" {
                            covered.insert(id);
                        }
                    }
                }
            }
        }
        let l = label(t);
        let deps: HashSet<&str> = t
            .get("after")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for id in handed {
            if covered.contains(&id) || !deps.contains(id.as_str()) {
                continue;
            }
            errors.push(format!(
                "{l}: the prompt hands this leaf {{{{resultPath:{id}}}}} but mustRead never names it — nothing proves the leaf opened it. Add it: \"mustRead\": [\"{{{{resultPath:{id}}}}}\"]"
            ));
        }
    }
}

/// Merge overlapping or adjacent 1-based inclusive line intervals.
pub fn merge_intervals(ranges: &[(usize, usize)]) -> Vec<(usize, usize)> {
    if ranges.is_empty() {
        return Vec::new();
    }
    let mut sorted = ranges.to_vec();
    sorted.sort_unstable();
    let mut out = vec![sorted[0]];
    for &(a, b) in &sorted[1..] {
        let last = out.last_mut().unwrap();
        if a <= last.1.saturating_add(1) {
            last.1 = last.1.max(b);
        } else {
            out.push((a, b));
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct RequiredRead {
    pub path: PathBuf,
    pub ranges: Vec<(usize, usize)>,
    pub whole: bool,
}

#[derive(Debug, Default)]
pub struct ResolvedMustRead {
    pub required: Vec<RequiredRead>,
    pub missed: Vec<String>,
    pub errors: Vec<String>,
}

fn count_lines(content: &str) -> usize {
    if content.is_empty() {
        return 0;
    }
    let mut n = content.bytes().filter(|&b| b == b'\n').count();
    if !content.ends_with('\n') {
        n += 1;
    }
    n
}

fn normalise_ranges(lines: &Value) -> Vec<(usize, usize)> {
    let Some(arr) = lines.as_array() else {
        return Vec::new();
    };
    let mut pairs = Vec::new();
    for p in arr {
        if let Some(a) = p.as_array() {
            if a.len() == 2 {
                if let (Some(s), Some(e)) = (as_int(&a[0]), as_int(&a[1])) {
                    if s >= 1 && e >= s {
                        pairs.push((s as usize, e as usize));
                    }
                }
            }
        }
    }
    merge_intervals(&pairs)
}

/// Port of `resolveMustRead` (`src/coverage.mjs:58-133`) for context-fit sizing.
pub fn resolve_must_read(
    entries: &[Value],
    cwd: &Path,
    substitute: &mut dyn FnMut(&str) -> Option<String>,
) -> ResolvedMustRead {
    let mut out = ResolvedMustRead::default();

    fn resolve_entry_path(cwd: &Path, p: &str) -> PathBuf {
        resolve_from(cwd, p)
    }

    fn handle(
        entry: &Value,
        cwd: &Path,
        substitute: &mut dyn FnMut(&str) -> Option<String>,
        out: &mut ResolvedMustRead,
    ) {
        if let Some(s) = entry.as_str() {
            add_file(s, None, cwd, substitute, out);
            return;
        }
        if let Some(obj) = entry.as_object() {
            if let Some(idx) = obj.get("index").and_then(Value::as_str) {
                let lane = obj.get("lane").and_then(as_int).and_then(|n| usize::try_from(n).ok());
                expand_index(idx, lane, cwd, substitute, out);
                return;
            }
            if let Some(p) = obj.get("path").and_then(Value::as_str) {
                add_file(p, obj.get("lines"), cwd, substitute, out);
                return;
            }
        }
        out.errors.push(format!(
            "mustRead entry is neither a string nor a {{path}}/{{index}} object: {}",
            to_string_js(entry)
        ));
    }

    fn add_file(
        raw_path: &str,
        lines: Option<&Value>,
        cwd: &Path,
        substitute: &mut dyn FnMut(&str) -> Option<String>,
        out: &mut ResolvedMustRead,
    ) {
        let Some(sub) = substitute(raw_path) else {
            return;
        };
        let path = resolve_entry_path(cwd, &sub);
        if let Some(l) = lines.filter(|v| v.is_array()) {
            out.required.push(RequiredRead {
                path,
                ranges: normalise_ranges(l),
                whole: false,
            });
            return;
        }
        match fs::read_to_string(&path) {
            Ok(content) => {
                let n = count_lines(&content);
                if n > 0 {
                    out.required.push(RequiredRead {
                        path,
                        ranges: vec![(1, n)],
                        whole: true,
                    });
                }
            }
            Err(e) => {
                out.errors.push(format!(
                    "{}: could not be read ({e}) — check the path",
                    path.display()
                ));
                out.missed.push(format!("{} (unreadable: {e})", path.display()));
            }
        }
    }

    fn expand_index(
        raw_path: &str,
        lane: Option<usize>,
        cwd: &Path,
        substitute: &mut dyn FnMut(&str) -> Option<String>,
        out: &mut ResolvedMustRead,
    ) {
        let Some(sub) = substitute(raw_path) else {
            return;
        };
        let path = resolve_entry_path(cwd, &sub);
        let doc: Value = match fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
        {
            Some(v) => v,
            None => {
                out.errors.push(format!(
                    "index {}: could not be read — check the path",
                    path.display()
                ));
                out.missed.push(format!("{} (unreadable)", path.display()));
                return;
            }
        };
        let all_entries = doc
            .get("entries")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let subset: Vec<Value> = if let Some(lane_idx) = lane {
            let lanes = doc
                .get("lanes")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let Some(indices) = lanes.get(lane_idx).and_then(Value::as_array) else {
                out.errors.push(format!(
                    "index {}: lane {lane_idx} is out of range ({} lane(s))",
                    path.display(),
                    lanes.len()
                ));
                out.missed.push(format!(
                    "{} (lane {lane_idx} out of range)",
                    path.display()
                ));
                return;
            };
            indices
                .iter()
                .filter_map(Value::as_u64)
                .filter_map(|i| all_entries.get(i as usize).cloned())
                .collect()
        } else {
            all_entries
        };
        for e in &subset {
            if let Some(nested) = e.as_object().and_then(|o| o.get("index")).and_then(Value::as_str) {
                out.errors.push(format!(
                    "index {}: entry '{nested}' nests another index — an index may not nest an index",
                    path.display()
                ));
                out.missed.push(format!("{nested} (nested index)"));
                continue;
            }
            handle(e, cwd, substitute, out);
        }
    }

    for entry in entries {
        handle(entry, cwd, substitute, &mut out);
    }
    out
}

#[cfg(test)]
#[path = "must_read_tests.rs"]
mod tests;

#[cfg(test)]
mod runner_wording_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_must_read_refusal_names_every_runner_that_can_prove_a_read() {
        let tasks = [json!({ "id": "t", "mustRead": ["src/a.rs"] })];
        let mut errors = Vec::new();
        validate_must_read_runners(
            &tasks,
            &mut errors,
            &|_| "task 't'".to_string(),
            &|_| "ollama".to_string(),
        );
        let msg = errors.join("\n");
        for name in ["Claude", ":cloud", "Codex", "Cursor", "Antigravity"] {
            assert!(msg.contains(name), "the refusal must name {name}:\n{msg}");
        }
    }
}
