const CODEX_SHELLS: &[&str] = &["cmd", "powershell", "pwsh", "bash", "sh"];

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

pub(crate) fn strip_stream_merges(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i + 2 < bytes.len()
            && bytes[i] == b'>'
            && bytes[i + 1] == b'&'
            && bytes[i + 2].is_ascii_digit()
        {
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

pub(crate) fn split_codex_pipelines(payload: &str) -> Vec<String> {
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
