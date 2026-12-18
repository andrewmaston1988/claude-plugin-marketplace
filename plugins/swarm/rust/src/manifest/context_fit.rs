use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::must_read::{merge_intervals, resolve_must_read};
use crate::contracts::{DEFAULT_CONTEXT_WINDOW, identity_key};
use crate::model_row::fmt_ctx;
use crate::text::format_tokens;

pub const BYTES_PER_TOKEN: f64 = 4.0;
pub const CONTEXT_FIT_SHARE: f64 = 0.5;
pub const CONTEXT_WARN_TOKENS: f64 = 100_000.0;

fn window_of(
    cache: &[Value],
    provider: &str,
    model: &str,
    context_window: Option<&str>,
) -> Option<(u64, u64)> {
    let want = identity_key(&serde_json::json!({ "provider": provider, "model": model }));
    let row = cache.iter().find(|r| identity_key(r) == want)?;
    let catalog = row.get("contextLength").and_then(Value::as_u64).filter(|&n| n > 0)?;
    let runner = row.get("runner").and_then(Value::as_str).unwrap_or("");
    let capped = runner == "claude" && context_window != Some("1m");
    let ctx = if capped {
        catalog.min(DEFAULT_CONTEXT_WINDOW)
    } else {
        catalog
    };
    Some((ctx, catalog))
}

fn range_bytes(path: &Path, ranges: &[(usize, usize)]) -> std::io::Result<usize> {
    use std::io::{BufRead, BufReader};
    let merged = merge_intervals(ranges);
    let Some(max_end) = merged.last().map(|&(_, b)| b) else {
        return Ok(0);
    };
    let file = fs::File::open(path)?;
    let mut reader = BufReader::new(file);
    let mut line = String::new();
    let mut line_no = 0usize;
    let mut idx = 0usize;
    let mut bytes = 0usize;
    while line_no < max_end {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            break;
        }
        line_no += 1;
        while idx < merged.len() && merged[idx].1 < line_no {
            idx += 1;
        }
        if idx < merged.len() && line_no >= merged[idx].0 && line_no <= merged[idx].1 {
            bytes += n;
        }
    }
    Ok(bytes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizedReads {
    pub bytes: usize,
    pub partial: bool,
}

/// Port of `sizeReads` (`src/manifest-context-fit.mjs:39-65`).
pub fn size_reads(task: &Value) -> SizedReads {
    let mut partial = task.get("worktreeName").is_some_and(|v| !v.is_null());
    let cwd = task
        .get("cwd")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let entries = task
        .get("mustRead")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    let mut sub = |s: &str| -> Option<String> {
        if s.contains("{{resultPath:") {
            partial = true;
            None
        } else {
            Some(s.to_string())
        }
    };
    let resolved = resolve_must_read(&entries, &cwd, &mut sub);
    if !resolved.missed.is_empty() {
        partial = true;
    }

    let mut by_path: HashMap<PathBuf, (bool, Vec<(usize, usize)>)> = HashMap::new();
    for r in resolved.required {
        let entry = by_path.entry(r.path).or_insert((false, Vec::new()));
        entry.0 |= r.whole;
        entry.1.extend(r.ranges);
    }

    let mut bytes = 0usize;
    for (path, (whole, ranges)) in by_path {
        let res = if whole {
            fs::metadata(&path).map(|m| m.len() as usize)
        } else {
            range_bytes(&path, &ranges)
        };
        match res {
            Ok(n) => bytes += n,
            Err(_) => partial = true,
        }
    }
    SizedReads { bytes, partial }
}

/// Port of `validateContextFit` (`src/manifest-context-fit.mjs:67-93`).
pub fn validate_context_fit(
    tasks: &[Value],
    cache: &[Value],
    errors: &mut Vec<String>,
    warnings: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
) {
    for t in tasks {
        if t.get("mustRead").and_then(Value::as_array).is_none() {
            continue;
        }
        let Some(provider) = t.get("provider").and_then(Value::as_str) else {
            continue;
        };
        let model = t.get("model").and_then(Value::as_str).unwrap_or("");
        let cw = t.get("contextWindow").and_then(Value::as_str);
        let mut seats = vec![(provider, model, label(t))];
        if let (Some(fm), Some(fp)) = (
            t.get("fallbackModel").and_then(Value::as_str),
            t.get("fallbackProvider").and_then(Value::as_str),
        ) {
            seats.push((fp, fm, format!("{} fallback", label(t))));
        }

        let sized = size_reads(t);
        if sized.bytes == 0 {
            continue;
        }
        let prompt_bytes = t.get("prompt").and_then(Value::as_str).unwrap_or("").len();
        let bytes = sized.bytes + prompt_bytes;
        let tokens = bytes as f64 / BYTES_PER_TOKEN;
        let prefix = if sized.partial { "≥" } else { "~" };

        for (p, m, name) in seats {
            match window_of(cache, p, m, cw) {
                None => {
                    if tokens >= CONTEXT_WARN_TOKENS {
                        warnings.push(format!(
                            "{name}: seats '{m}' with no declared context window, but its mustRead is {prefix}{} tokens — check context fit before dispatch.",
                            format_tokens(tokens.round() as u64)
                        ));
                    }
                }
                Some((ctx, catalog)) => {
                    let budget = ctx as f64 * CONTEXT_FIT_SHARE;
                    if tokens <= budget {
                        continue;
                    }
                    let cap_note = if ctx < catalog {
                        format!(
                            " of its {} — the CLI default without \"contextWindow\": \"1m\"",
                            fmt_ctx(catalog)
                        )
                    } else {
                        String::new()
                    };
                    errors.push(format!(
                        "{name}: seats '{m}' ({}{cap_note}), but its mustRead is {prefix}{} tokens ({} KB) — over the {}% budget ({}). Seat a larger-context model ('swarm models' prints ctx per row), or split the reads across more lanes.",
                        fmt_ctx(ctx),
                        format_tokens(tokens.round() as u64),
                        ((bytes as f64) / 1000.0).round() as u64,
                        (CONTEXT_FIT_SHARE * 100.0).round() as u64,
                        format_tokens(budget.round() as u64)
                    ));
                }
            }
        }
    }
}
