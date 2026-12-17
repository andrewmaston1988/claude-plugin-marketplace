use regex::Regex;
use std::sync::OnceLock;

const DISPATCH_WORD: &str = r#"(?:node(?:\.exe)?\s+["']?[^"'\s]*swarm\.mjs["']?|["']?(?:[^"'\s]*[\\/])?swarm(?:\.cmd|\.ps1)?["']?)"#;
const ANCHOR: &str = r"(?:^|;|&&|\|\||\||\()";
const ANCHOR_LINE_BREAK: &str = r"(?:^|;|&&|\|\||\||\(|\n)";

pub fn swarm_subcommand_re(sub: &str, line_break: bool) -> Regex {
    let anchor = if line_break { ANCHOR_LINE_BREAK } else { ANCHOR };
    // `(?-u:\b)` keeps JS ASCII word-boundary semantics.
    let pattern = format!(r"{anchor}\s*(?:nohup\s+)?{DISPATCH_WORD}\s+{sub}(?-u:\b)");
    Regex::new(&pattern).expect("valid swarm subcommand regex")
}

pub fn dispatch_run_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| swarm_subcommand_re("run", false))
}

pub fn confirm_token(cmd: &str) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?:^|\s)--confirm(?:=|\s+)(\S+)").unwrap());
    let last = re.captures_iter(cmd).last()?;
    let raw = last.get(1)?.as_str();
    let stripped = if raw.len() >= 2
        && ((raw.starts_with('"') && raw.ends_with('"'))
            || (raw.starts_with('\'') && raw.ends_with('\'')))
    {
        &raw[1..raw.len() - 1]
    } else {
        raw
    };
    Some(stripped.to_string())
}

/// Replace every quoted span with spaces, keeping char indices. Mirrors `hooks/output-guard.mjs:19-52`.
pub fn blank_quoted(command: &str) -> String {
    let chars: Vec<char> = command.chars().collect();
    let mut out = chars.clone();
    let blank = |out: &mut [char], from: usize, to: usize| {
        let limit = to.min(out.len());
        for ch in out.iter_mut().take(limit).skip(from) {
            if *ch != '\n' && *ch != '\r' {
                *ch = ' ';
            }
        }
    };
    let mut i = 0;
    while i < chars.len() {
        let q = chars[i];
        if q == '@' && i + 1 < chars.len() && (chars[i + 1] == '\'' || chars[i + 1] == '"') {
            let quote = chars[i + 1];
            let mut stop = chars.len();
            let mut k = i + 2;
            while k + 2 < chars.len() {
                if chars[k] == '\n' && chars[k + 1] == quote && chars[k + 2] == '@' {
                    stop = k + 3;
                    break;
                }
                k += 1;
            }
            blank(&mut out, i, stop);
            i = stop;
            continue;
        }
        if q == '\'' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '\'' {
                j += 1;
            }
            blank(&mut out, i, (j + 1).min(chars.len()));
            i = j + 1;
            continue;
        }
        if q == '"' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != '"' {
                j += if chars[j] == '\\' { 2 } else { 1 };
            }
            blank(&mut out, i, (j + 1).min(chars.len()));
            i = j + 1;
            continue;
        }
        i += 1;
    }
    out.into_iter().collect()
}

pub fn statement_end(cmd: &str, from: usize) -> usize {
    let bytes = cmd.as_bytes();
    let mut i = from;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b';' {
            return i;
        }
        if (b == b'&' || b == b'|') && bytes.get(i + 1) == Some(&b) {
            return i;
        }
        i += 1;
    }
    bytes.len()
}

pub fn is_piped(cmd: &str, from: usize) -> bool {
    let bytes = cmd.as_bytes();
    let end = statement_end(cmd, from);
    for i in from..end {
        if bytes[i] != b'|' {
            continue;
        }
        if bytes.get(i + 1) == Some(&b'|') || (i > 0 && bytes[i - 1] == b'|') {
            continue;
        }
        return true;
    }
    false
}

pub fn has_process_sub(cmd: &str, from: usize) -> bool {
    cmd[from..statement_end(cmd, from)].contains(">(")
}

pub fn has_redirect(cmd: &str) -> bool {
    let bytes = cmd.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] != b'>' {
            continue;
        }
        // Matches `\d?>>?(?![=])`: either `>>` not followed by `=`, or `>` not followed by `=` or `>`.
        if bytes.get(i + 1) == Some(&b'>') {
            if bytes.get(i + 2) != Some(&b'=') {
                return true;
            }
        } else if bytes.get(i + 1) != Some(&b'=') {
            return true;
        }
    }
    false
}

pub fn has_nohup(cmd: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(^|\s|;|&&)nohup\s").unwrap())
        .is_match(cmd)
}

pub fn has_trailing_amp(cmd: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"&\s*$").unwrap()).is_match(cmd)
}

// ---- git `!` alias predicate (moved from hook.rs:88-153) ----

fn word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

fn word_at(text: &str, index: usize) -> bool {
    text.as_bytes().get(index).copied().is_some_and(word)
}

fn whole_words<'a>(text: &'a str, token: &'a str) -> impl Iterator<Item = &'a str> {
    text.match_indices(token).filter_map(move |(index, _)| {
        let end = index + token.len();
        if (index > 0 && word_at(text, index - 1)) || word_at(text, end) {
            return None;
        }
        Some(&text[end..])
    })
}

fn js_space(ch: char) -> bool {
    matches!(
        ch,
        '\u{0009}'..='\u{000D}'
            | ' '
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn after_space(text: &str) -> Option<&str> {
    let trimmed = text.trim_start_matches(js_space);
    (trimmed.len() < text.len()).then_some(trimmed)
}

fn after_alias_name(text: &str) -> Option<&str> {
    let tail = text
        .trim_start_matches(|ch: char| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'));
    (tail.len() < text.len()).then_some(tail)
}

fn unquote(text: &str) -> &str {
    text.strip_prefix(['\'', '"']).unwrap_or(text)
}

pub fn bang_alias(command: &str) -> bool {
    command.split([';', '&', '|']).any(|segment| {
        for git in whole_words(segment, "git") {
            let line = git.split('\n').next().unwrap_or("");
            let inline = line.match_indices("-c").any(|(index, _)| {
                after_space(&git[index + 2..])
                    .and_then(|text| unquote(text).strip_prefix("alias."))
                    .and_then(after_alias_name)
                    .and_then(|text| text.strip_prefix('='))
                    .is_some_and(|text| unquote(text).starts_with('!'))
            });
            let configured = whole_words(line, "config").any(|tail| {
                let config = &git[line.len() - tail.len()..];
                tail.match_indices("alias.").any(|(index, _)| {
                    (index == 0 || !word_at(config, index - 1))
                        && after_alias_name(&config[index + "alias.".len()..])
                            .and_then(after_space)
                            .is_some_and(|text| unquote(text).starts_with('!'))
                })
            });
            if inline || configured {
                return true;
            }
        }
        false
    })
}
