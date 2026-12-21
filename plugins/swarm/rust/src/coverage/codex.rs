use std::collections::HashMap;
use std::path::Path;

use crate::coverage::ReadSpan;
use crate::coverage::codex_shell::{
    split_codex_pipelines, strip_stream_merges, unwrap_codex_shell_payload,
};

/// Codex middle-truncates command output past this byte budget before the model sees it.
pub const CODEX_MODEL_OUTPUT_BYTES: usize = 40_000;

fn starts_with_ascii_ci(s: &str, prefix: &[u8]) -> bool {
    s.as_bytes()
        .get(..prefix.len())
        .is_some_and(|b| b.eq_ignore_ascii_case(prefix))
}

fn count_lines(s: &str) -> usize {
    if s.is_empty() {
        return 0;
    }
    let nl = s.as_bytes().iter().filter(|&&b| b == b'\n').count();
    if s.ends_with('\n') { nl } else { nl + 1 }
}

fn apply_output_truncation(mut span: ReadSpan, output: Option<&str>) -> Vec<ReadSpan> {
    let Some(out) = output else {
        return vec![span];
    };
    if out.is_empty() {
        return Vec::new();
    }
    let bytes = out.as_bytes();
    if bytes.len() <= CODEX_MODEL_OUTPUT_BYTES {
        let actual_lines = count_lines(out);
        if actual_lines == 0 {
            return Vec::new();
        }
        let max_end = span.start.saturating_add(actual_lines).saturating_sub(1);
        span.end = Some(span.end.map_or(max_end, |e| e.min(max_end)));
        return vec![span];
    }
    let half = CODEX_MODEL_OUTPUT_BYTES / 2;
    let head = String::from_utf8_lossy(&bytes[..half])
        .as_bytes()
        .iter()
        .filter(|&&b| b == b'\n')
        .count();
    let tail = String::from_utf8_lossy(&bytes[bytes.len() - half..])
        .as_bytes()
        .iter()
        .filter(|&&b| b == b'\n')
        .count()
        .saturating_sub(1);
    let end = span.end.unwrap_or_else(|| count_lines(out));
    let mut windows = Vec::new();
    if head > 0 {
        windows.push(ReadSpan {
            path: span.path.clone(),
            start: span.start,
            end: Some(span.start.saturating_add(head).saturating_sub(1)),
        });
    }
    if tail > 0 && end >= tail {
        windows.push(ReadSpan {
            path: span.path,
            start: end.saturating_sub(tail).saturating_add(1),
            end: Some(end),
        });
    }
    windows
}

/// Extract file read spans from a Codex `command_execution` command string (exit_code == 0).
/// Ports `src/coverage-codex.mjs` (`codexShellPayload`, `codexPipelines`, `resolveJoinPaths`,
/// `codexWindowedSpec`, `codexReadSpec`, `codexPath`, `codexWindows`) so Windows PowerShell
/// (`pwsh.exe -Command "Get-Content -Raw -LiteralPath '...'"`, `@(Get-Content ...)[a..b]`)
/// and Unix (`bash -lc "sed -n ..."`) commands are all counted consistently.
pub fn extract_codex_read_spans(
    cmd: &str,
    aggregated_output: Option<&str>,
    base_dir: &Path,
    spans: &mut Vec<ReadSpan>,
) {
    let trimmed = cmd.trim();
    let payload = unwrap_codex_shell_payload(trimmed).unwrap_or_else(|| trimmed.to_string());
    // Strip benign stream merges (`2>&1`, `1>&2`, etc.) BEFORE splitting on `&`.
    let cleaned = strip_stream_merges(&payload);
    let mut vars: HashMap<String, String> = HashMap::new();
    let mut emitters = 0usize;
    let mut local_spans = Vec::new();
    for segment in split_codex_pipelines(&cleaned) {
        let pipeline = segment.trim();
        if pipeline.is_empty() {
            continue;
        }
        if let Some((var_name, val_opt)) = parse_ps_assignment(pipeline) {
            if let Some(val) = val_opt {
                vars.insert(var_name, val);
            } else {
                vars.remove(&var_name);
            }
            continue;
        }
        emitters += 1;
        // Reject pipes and output redirects (mirrors `coverage-codex.mjs:271`).
        if pipeline.contains('|') || pipeline.contains('>') {
            continue;
        }
        let Some(resolved) = resolve_join_paths(pipeline, &vars) else {
            continue;
        };
        if let Some(span) = parse_codex_read_statement(&resolved, base_dir) {
            local_spans.push(span);
        }
    }
    // Multi-emitter command whose combined output exceeded Codex's 40 KB cap cannot be attributed.
    if emitters > 1
        && aggregated_output.is_some_and(|o| o.len() > CODEX_MODEL_OUTPUT_BYTES)
    {
        return;
    }
    for span in local_spans {
        spans.extend(apply_output_truncation(span, aggregated_output));
    }
}

fn parse_ps_assignment(pipeline: &str) -> Option<(String, Option<String>)> {
    let rest = pipeline.strip_prefix('$')?;
    let name_end = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(rest.len());
    if name_end == 0 {
        return None;
    }
    let name = rest[..name_end].to_ascii_lowercase();
    let after = rest[name_end..].trim_start();
    let rhs = after.strip_prefix('=')?.trim();
    if rhs.starts_with('\'') && rhs.ends_with('\'') && rhs.len() >= 2 && !rhs[1..rhs.len() - 1].contains('\'') {
        return Some((name, Some(rhs[1..rhs.len() - 1].to_string())));
    }
    if rhs.starts_with('"')
        && rhs.ends_with('"')
        && rhs.len() >= 2
        && !rhs[1..rhs.len() - 1].contains(['"', '$'])
    {
        return Some((name, Some(rhs[1..rhs.len() - 1].to_string())));
    }
    Some((name, None))
}

fn resolve_join_paths(pipeline: &str, vars: &HashMap<String, String>) -> Option<String> {
    let mut out = String::with_capacity(pipeline.len());
    let mut rest = pipeline;
    while let Some(open) = rest.find('(') {
        out.push_str(&rest[..open]);
        let inside_start = &rest[open + 1..];
        let trimmed = inside_start.trim_start();
        if starts_with_ascii_ci(trimmed, b"join-path")
            && trimmed.as_bytes().get(9).is_some_and(u8::is_ascii_whitespace)
            && let Some(close) = inside_start.find(')')
        {
            let args = trimmed[9..close - (inside_start.len() - trimmed.len())].trim();
            if let Some(var_rest) = args.strip_prefix('$') {
                let name_end = var_rest
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .unwrap_or(var_rest.len());
                let name = var_rest[..name_end].to_ascii_lowercase();
                let lit = var_rest[name_end..].trim();
                let rel = if lit.starts_with('\'') && lit.ends_with('\'') && lit.len() >= 2 {
                    Some(&lit[1..lit.len() - 1])
                } else if lit.starts_with('"') && lit.ends_with('"') && lit.len() >= 2 {
                    Some(&lit[1..lit.len() - 1])
                } else {
                    None
                };
                if let Some(rel_s) = rel {
                    let base = vars.get(&name)?;
                    let sep = if base.contains('\\') { '\\' } else { '/' };
                    let b = base.trim_end_matches(['/', '\\']);
                    let r = rel_s.trim_start_matches(['/', '\\']);
                    out.push('"');
                    out.push_str(b);
                    out.push(sep);
                    out.push_str(r);
                    out.push('"');
                    rest = &inside_start[close + 1..];
                    continue;
                }
            }
        }
        out.push('(');
        rest = inside_start;
    }
    out.push_str(rest);
    Some(out)
}

/// Parse `@(Get-Content [-LiteralPath] <path>)[a..b]` (0-based slice → 1-based `(a+1, Some(b+1))`).
fn parse_windowed_get_content(pipeline: &str) -> Option<(String, usize, Option<usize>)> {
    let cleaned = pipeline.trim().replace("\\\"", "\"");
    let rest = cleaned.strip_prefix("@(")?;
    let close = rest.rfind(')')?;
    let inside = rest[..close].trim();
    let bracket = rest[close + 1..].trim();
    let slice = bracket.strip_prefix('[')?.strip_suffix(']')?.trim();
    let (from_s, to_s) = slice.split_once("..")?;
    let from = from_s.trim().parse::<usize>().ok()?;
    let to = to_s.trim().parse::<usize>().ok()?;
    if to < from {
        return None;
    }
    if !starts_with_ascii_ci(inside, b"get-content") {
        return None;
    }
    let mut arg = inside[11..].trim_start();
    if starts_with_ascii_ci(arg, b"-literalpath")
        && arg.as_bytes().get(12).is_some_and(u8::is_ascii_whitespace)
    {
        arg = arg[12..].trim_start();
    }
    let path = if arg.starts_with('"') && arg.ends_with('"') && arg.len() >= 2 {
        arg[1..arg.len() - 1].to_string()
    } else if arg.starts_with('\'') && arg.ends_with('\'') && arg.len() >= 2 {
        arg[1..arg.len() - 1].replace("''", "'")
    } else if !arg.is_empty() && !arg.contains(char::is_whitespace) {
        arg.to_string()
    } else {
        return None;
    };
    Some((path, from + 1, Some(to + 1)))
}

fn codex_tokens(pipeline: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = pipeline.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        if chars[i] == '"' || chars[i] == '\'' {
            let q = chars[i];
            let mut tok = String::new();
            i += 1;
            while i < chars.len() {
                if chars[i] == q {
                    if q == '\'' && i + 1 < chars.len() && chars[i + 1] == '\'' {
                        tok.push('\'');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                tok.push(chars[i]);
                i += 1;
            }
            out.push(tok);
        } else {
            let mut tok = String::new();
            while i < chars.len() && !chars[i].is_whitespace() {
                tok.push(chars[i]);
                i += 1;
            }
            out.push(tok.trim_matches(['"', '\'']).to_string());
        }
    }
    out
}

fn normalize_codex_path(raw: &str, base_dir: &Path) -> Option<String> {
    if raw.starts_with('$') || raw.starts_with('(') {
        return None;
    }
    let mut collapsed = String::with_capacity(raw.len());
    let mut prev_bs = false;
    for ch in raw.chars() {
        if ch == '\\' {
            if !prev_bs {
                collapsed.push(ch);
            }
            prev_bs = true;
        } else {
            collapsed.push(ch);
            prev_bs = false;
        }
    }
    let trimmed = collapsed.trim_start_matches('\\');
    let cleaned = if trimmed.as_bytes().len() >= 2
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
    {
        trimmed
    } else {
        collapsed.as_str()
    };
    #[cfg(windows)]
    if cleaned.starts_with('/') && !cleaned.starts_with("//") {
        return Some(cleaned.to_string());
    }
    let candidate = crate::paths::resolve_from(base_dir, cleaned);
    Some(candidate.to_string_lossy().into_owned())
}

fn parse_codex_read_statement(stmt: &str, base_dir: &Path) -> Option<ReadSpan> {
    if let Some((raw_path, start, end)) = parse_windowed_get_content(stmt) {
        let path = normalize_codex_path(&raw_path, base_dir)?;
        return Some(ReadSpan { path, start, end });
    }
    let toks = codex_tokens(stmt);
    if toks.len() < 2 {
        return None;
    }
    let bin = toks[0]
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&toks[0])
        .to_ascii_lowercase();
    let rest = &toks[1..];
    let first_path = |skip: &[usize]| -> Option<&str> {
        rest.iter()
            .enumerate()
            .find(|(i, t)| !skip.contains(i) && !t.starts_with('-'))
            .map(|(_, t)| t.as_str())
    };
    let (raw_path, start, end) = match bin.as_str() {
        "sed" => {
            let idx = rest.iter().position(|t| t == "-n")?;
            let expr = rest.get(idx + 1)?;
            let range_str = expr.strip_suffix('p')?;
            let (a_s, b_s) = range_str.split_once(',')?;
            let a = a_s.parse::<usize>().ok()?;
            let b = b_s.parse::<usize>().ok()?;
            if a == 0 || b < a {
                return None;
            }
            (first_path(&[idx, idx + 1])?, a, Some(b))
        }
        "head" => {
            let idx = rest.iter().position(|t| t == "-n")?;
            let n = rest.get(idx + 1)?.parse::<usize>().ok()?;
            if n == 0 {
                return None;
            }
            (first_path(&[idx, idx + 1])?, 1, Some(n))
        }
        "get-content" => {
            if let Some(idx) = rest.iter().position(|t| t.eq_ignore_ascii_case("-totalcount")) {
                let n = rest.get(idx + 1)?.parse::<usize>().ok()?;
                if n == 0 {
                    return None;
                }
                (first_path(&[idx, idx + 1])?, 1, Some(n))
            } else {
                if rest.iter().any(|t| {
                    matches!(
                        t.to_ascii_lowercase().as_str(),
                        "-head" | "-tail" | "-first" | "-last"
                    )
                }) {
                    return None;
                }
                (first_path(&[])?, 1, None)
            }
        }
        "nl" => {
            // `nl -ba <path>`, `nl -b a -w 4 <path>`, etc. Skip value-taking flags.
            let mut skip = Vec::new();
            let mut i = 0;
            while i < rest.len() {
                let low = rest[i].to_ascii_lowercase();
                if matches!(
                    low.as_str(),
                    "-b" | "-d" | "-f" | "-h" | "-i" | "-l" | "-n" | "-s" | "-v" | "-w"
                ) {
                    skip.push(i);
                    skip.push(i + 1);
                    i += 2;
                    continue;
                }
                i += 1;
            }
            (first_path(&skip)?, 1, None)
        }
        "cat" | "type" => (first_path(&[])?, 1, None),
        _ => return None,
    };
    let path = normalize_codex_path(raw_path, base_dir)?;
    Some(ReadSpan { path, start, end })
}

#[cfg(test)]
#[path = "codex_tests.rs"]
mod tests;
