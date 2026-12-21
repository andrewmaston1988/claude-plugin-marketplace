use std::collections::HashMap;
use std::path::Path;

use crate::coverage::ReadSpan;

const CODEX_SHELLS: &[&str] = &["cmd", "powershell", "pwsh", "bash", "sh"];

/// Extract file read spans from a Codex `command_execution` command string (exit_code == 0).
/// Ports `src/coverage-codex.mjs` (`codexShellPayload`, `codexPipelines`, `resolveJoinPaths`,
/// `codexWindowedSpec`, `codexReadSpec`, `codexPath`) verbatim so Windows PowerShell
/// (`pwsh.exe -Command "Get-Content -Raw -LiteralPath '...'"`, `@(Get-Content ...)[a..b]`)
/// and Unix (`bash -lc "sed -n ..."`) commands are all counted consistently.
pub fn extract_codex_read_spans(cmd: &str, base_dir: &Path, spans: &mut Vec<ReadSpan>) {
    let trimmed = cmd.trim();
    let payload = unwrap_codex_shell_payload(trimmed).unwrap_or_else(|| trimmed.to_string());
    // Strip benign stream merges (`2>&1`, `1>&2`, etc.) BEFORE splitting on `&`.
    let cleaned = strip_stream_merges(&payload);
    let mut vars: HashMap<String, String> = HashMap::new();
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
        // Reject pipes and output redirects (mirrors `coverage-codex.mjs:271`).
        if pipeline.contains('|') || pipeline.contains('>') {
            continue;
        }
        let Some(resolved) = resolve_join_paths(pipeline, &vars) else {
            continue;
        };
        if let Some(span) = parse_codex_read_statement(&resolved, base_dir) {
            spans.push(span);
        }
    }
}

/// Unwrap `<shell> [pre-switches] (/c | -c | -lc | -command) <arg>` for cmd, powershell,
/// pwsh, bash, and sh (case-insensitive, stripping path prefix and `.exe`/`.cmd`/`.bat`/`.com`).
pub fn unwrap_codex_shell_payload(command: &str) -> Option<String> {
    let s = command.trim_start();
    let (exe_raw, mut rest) = consume_shell_token(s)?;
    let exe_base = exe_raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&exe_raw)
        .to_ascii_lowercase();
    let exe = exe_base
        .strip_suffix(".exe")
        .or_else(|| exe_base.strip_suffix(".cmd"))
        .or_else(|| exe_base.strip_suffix(".bat"))
        .or_else(|| exe_base.strip_suffix(".com"))
        .unwrap_or(&exe_base);
    if !CODEX_SHELLS.contains(&exe) {
        return None;
    }

    loop {
        rest = rest.trim_start();
        let (tok, after) = consume_shell_token(rest)?;
        let low = tok.to_ascii_lowercase();
        if matches!(low.as_str(), "-noprofile" | "-noninteractive" | "-nologo") {
            rest = after;
            continue;
        }
        if low == "-executionpolicy" {
            let (_, after_val) = consume_shell_token(after.trim_start())?;
            rest = after_val;
            continue;
        }
        if matches!(low.as_str(), "/c" | "-c" | "-lc" | "-command") {
            let arg = after.trim();
            if arg.is_empty() {
                return None;
            }
            return shell_word(arg).filter(|w| !w.is_empty());
        }
        return None;
    }
}

fn consume_shell_token(s: &str) -> Option<(String, &str)> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    if bytes[0] == b'"' || bytes[0] == b'\'' {
        let q = bytes[0];
        let mut out = String::new();
        let mut i = 1;
        while i < bytes.len() {
            if q == b'"' && bytes[i] == b'\\' && i + 1 < bytes.len() {
                let next = bytes[i + 1];
                if matches!(next, b'"' | b'\\' | b'$' | b'`') {
                    out.push(next as char);
                    i += 2;
                    continue;
                }
            }
            if bytes[i] == q {
                return Some((out, &s[i + 1..]));
            }
            let ch = s[i..].chars().next()?;
            out.push(ch);
            i += ch.len_utf8();
        }
        return None;
    }
    let end = s.find(char::is_whitespace).unwrap_or(s.len());
    Some((s[..end].to_string(), &s[end..]))
}

/// Port of `shellWord` (`src/coverage-codex.mjs:132-151`).
fn shell_word(arg: &str) -> Option<String> {
    let chars: Vec<char> = arg.chars().collect();
    let mut out = String::with_capacity(arg.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\'' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '\'' {
                out.push(chars[j]);
                j += 1;
            }
            if j >= chars.len() {
                return None;
            }
            i = j + 1;
        } else if chars[i] == '"' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '"' {
                if chars[j] == '\\'
                    && j + 1 < chars.len()
                    && matches!(chars[j + 1], '"' | '\\' | '$' | '`')
                {
                    j += 1;
                }
                out.push(chars[j]);
                j += 1;
            }
            if j >= chars.len() {
                return None;
            }
            i = j + 1;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    Some(out)
}

fn strip_stream_merges(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        // Match optional digits followed by `>&` and one or more digits.
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i + 2 < bytes.len() && bytes[i] == b'>' && bytes[i + 1] == b'&' && bytes[i + 2].is_ascii_digit() {
            i += 2;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            continue;
        }
        i = start;
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn split_codex_pipelines(payload: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in payload.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            }
            cur.push(ch);
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            cur.push(ch);
        } else if ch == '&' || ch == ';' || ch == '\n' {
            let piece = if ch == '\n' {
                cur.trim_end_matches('\r').to_string()
            } else {
                std::mem::take(&mut cur)
            };
            cur.clear();
            out.push(piece);
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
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
        if trimmed.len() >= 9 && trimmed[..9].eq_ignore_ascii_case("join-path")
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
    if inside.len() < 11 || !inside[..11].eq_ignore_ascii_case("get-content") {
        return None;
    }
    let mut arg = inside[11..].trim_start();
    if arg.len() >= 12
        && arg[..12].eq_ignore_ascii_case("-literalpath")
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
            while i < chars.len() && chars[i] != q {
                if q == '\'' && chars[i] == '\'' && i + 1 < chars.len() && chars[i + 1] == '\'' {
                    tok.push('\'');
                    i += 2;
                    continue;
                }
                tok.push(chars[i]);
                i += 1;
            }
            if i < chars.len() {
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
    let candidate = if Path::new(cleaned).is_absolute()
        || (cleaned.as_bytes().len() >= 3
            && cleaned.as_bytes()[0].is_ascii_alphabetic()
            && cleaned.as_bytes()[1] == b':'
            && (cleaned.as_bytes()[2] == b'/' || cleaned.as_bytes()[2] == b'\\'))
    {
        Path::new(cleaned).to_path_buf()
    } else {
        base_dir.join(cleaned)
    };
    if !candidate.is_file() {
        return None;
    }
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
        "cat" | "type" => (first_path(&[])?, 1, None),
        _ => return None,
    };
    let path = normalize_codex_path(raw_path, base_dir)?;
    Some(ReadSpan { path, start, end })
}
