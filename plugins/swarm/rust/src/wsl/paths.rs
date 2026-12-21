use std::collections::HashSet;

pub use crate::host::current_host_id as host_id;

pub const SERVICE_UNIT: &str = "swarm-service";
pub const SERVICE_UNIT_REL: &str = ".config/systemd/user/swarm-service.service";
pub const SERVICE_BIN_REL: &str = "bin/swarm";
pub const SERVICE_ENTRY_RELS: &[&str] = &[SERVICE_BIN_REL];
pub const SERVICE_SHIM: &str = ".local/bin/swarm-service";
pub const SERVICE_DIR: &str = ".swarm-service";

pub fn is_service_entry(path: &str) -> bool {
    SERVICE_ENTRY_RELS
        .iter()
        .any(|rel| path.ends_with(&format!("/{rel}")))
}

pub fn is_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

pub fn trim_sep(p: &str) -> String {
    if p.len() <= 1 {
        return p.to_string();
    }
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        return "/".to_string();
    }
    let b = trimmed.as_bytes();
    if b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return format!("{trimmed}/");
    }
    trimmed.to_string()
}

pub fn win_to_wsl(p: &str, mount_root: &str) -> String {
    if !is_windows_path(p) {
        return p.to_string();
    }
    let drive = (p.as_bytes()[0] as char).to_ascii_lowercase();
    let rest = p[3..].replace('\\', "/");
    format!("{mount_root}/{drive}/{rest}")
}

pub fn wsl_to_win(p: &str, mount_root: &str) -> Option<String> {
    let prefix = format!("{mount_root}/");
    let rest = p.strip_prefix(&prefix)?;
    let b = rest.as_bytes();
    if b.len() < 2 || !b[0].is_ascii_alphabetic() || b[1] != b'/' {
        return None;
    }
    let drive = (b[0] as char).to_ascii_uppercase();
    let tail = rest[2..].replace('/', "\\");
    Some(format!("{drive}:\\{tail}"))
}

fn is_word_or_sep(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '/' || c == '\\'
}

fn is_bare_stop(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ')' | ',' | ':' | ';' | '<' | '>')
}

fn is_path_start(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
    {
        return true;
    }
    if b.len() >= 3
        && (b[0] == b'/' || b[0] == b'\\')
        && (b[1] == b'/' || b[1] == b'\\')
        && b[2] != b'/'
    {
        return true;
    }
    b.len() >= 2 && b[0] == b'/' && b[1] != b'/'
}

fn match_known_prefix(rest: &str, roots: &[String]) -> Option<usize> {
    for root in roots {
        if root.is_empty() {
            continue;
        }
        let rbytes = root.as_bytes();
        let sbytes = rest.as_bytes();
        if sbytes.len() < rbytes.len() {
            continue;
        }
        let mut matched = true;
        for (rc, sc) in rbytes.iter().zip(sbytes.iter()) {
            let ok = if *rc == b'/' {
                *sc == b'/' || *sc == b'\\'
            } else {
                rc.eq_ignore_ascii_case(sc)
            };
            if !ok {
                matched = false;
                break;
            }
        }
        if !matched {
            continue;
        }
        let after = &rest[rbytes.len()..];
        let boundary_ok = after.is_empty()
            || after.starts_with('/')
            || after.starts_with('\\')
            || after
                .chars()
                .next()
                .is_some_and(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | ')' | ',' | ':' | ';'));
        if !boundary_ok {
            continue;
        }
        let mut end = rbytes.len();
        if after.starts_with('/') || after.starts_with('\\') {
            end += 1;
            for ch in rest[end..].chars() {
                if is_bare_stop(ch) {
                    break;
                }
                end += ch.len_utf8();
            }
        }
        return Some(end);
    }
    None
}

/// Scanner port of `rewritePathText` (`src/wsl/paths.mjs:47-60`).
/// Rewrites quoted and bare Windows, UNC, and POSIX paths with known-prefix support
/// and the dot-preceded slash exception.
pub fn rewrite_path_text<F>(text: &str, mut rewrite: F, roots: &[String]) -> String
where
    F: FnMut(&str) -> String,
{
    let mut uniq_roots: Vec<String> = {
        let mut seen = HashSet::new();
        roots
            .iter()
            .map(|r| r.replace('\\', "/"))
            .filter(|r| !r.is_empty() && seen.insert(r.clone()))
            .collect()
    };
    uniq_roots.sort_by(|a, b| b.len().cmp(&a.len()));

    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    let mut prev: Option<char> = None;

    while i < text.len() {
        let rest = &text[i..];
        let ch = rest.chars().next().unwrap();

        // 1. Quoted path: (?<![\w/\\])(["'`])((?:[a-z]:[/\\]|[/\\]{2}|\/)(?!\/).*?)\1
        if matches!(ch, '"' | '\'' | '`') && !prev.is_some_and(is_word_or_sep) {
            let inner = &rest[1..];
            if is_path_start(inner)
                && let Some(close_rel) = inner.find(ch)
            {
                let quoted = &inner[..close_rel];
                let translated = rewrite(quoted);
                out.push(ch);
                out.push_str(&translated);
                out.push(ch);
                i += 1 + close_rel + 1;
                prev = Some(ch);
                continue;
            }
        }

        // 2. Bare path: (?<![\w/\\:])(known | barePath)
        let bare_allowed = !prev.is_some_and(|p| is_word_or_sep(p) || p == ':');
        if bare_allowed {
            if let Some(len) = match_known_prefix(rest, &uniq_roots) {
                let slice = &rest[..len];
                if slice.starts_with('/') && prev == Some('.') {
                    out.push_str(slice);
                } else {
                    out.push_str(&rewrite(slice));
                }
                prev = slice.chars().last();
                i += len;
                continue;
            }
            if is_path_start(rest) {
                let mut end = if is_windows_path(rest) { 3 } else { 0 };
                for c in rest[end..].chars() {
                    if is_bare_stop(c) {
                        break;
                    }
                    end += c.len_utf8();
                }
                if end > 1 {
                    let slice = &rest[..end];
                    if slice.starts_with('/') && prev == Some('.') {
                        out.push_str(slice);
                    } else {
                        out.push_str(&rewrite(slice));
                    }
                    prev = slice.chars().last();
                    i += end;
                    continue;
                }
            }
        }

        out.push(ch);
        prev = Some(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn translates_windows_unc_posix_quoted_and_dot_exception() {
        assert_eq!(win_to_wsl(r"C:\code\app", "/mnt"), "/mnt/c/code/app");
        assert_eq!(wsl_to_win("/mnt/c/code/app", "/mnt").as_deref(), Some(r"C:\code\app"));
        assert_eq!(wsl_to_win("/home/u/app", "/mnt"), None);

        let text = r#"open "C:\My Code\a.rs" and C:\code\b.rs and ./rel/path"#;
        let out = rewrite_path_text(text, |p| win_to_wsl(p, "/mnt"), &[]);
        assert_eq!(out, r#"open "/mnt/c/My Code/a.rs" and /mnt/c/code/b.rs and ./rel/path"#);

        let known = rewrite_path_text(
            r"see C:\My Root\sub\file.txt done",
            |p| win_to_wsl(p, "/mnt"),
            &[r"C:\My Root".to_string()],
        );
        assert_eq!(known, "see /mnt/c/My Root/sub/file.txt done");
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use crate::manifest::CONFLICT_REMEDY;
    use crate::task_key::{same_definition, task_key};
    use serde_json::json;

    #[test]
    fn wsl_paths_task_key_and_conflict_remedy_invariants() {
        assert_eq!(trim_sep("/"), "/");
        assert_eq!(trim_sep("//"), "/");
        assert_eq!(trim_sep("C:/"), "C:/");
        assert_eq!(trim_sep("/a/b/"), "/a/b");
        assert!(is_windows_path(r"C:\code\repo"));
        assert!(is_windows_path("D:/work"));
        assert!(!is_windows_path("/mnt/c/code"));
        assert!(is_service_entry(&format!("/home/u/.swarm/copies/v/{SERVICE_BIN_REL}")));
        assert!(!is_service_entry("/home/u/.swarm/other"));
        assert!(!SERVICE_UNIT_REL.is_empty() && !SERVICE_SHIM.is_empty());
        assert!(CONFLICT_REMEDY.contains("swarm status") && CONFLICT_REMEDY.contains("resultsDir"));

        let t1 = json!({
            "id": "walk",
            "model": "sonnet",
            "provider": "claude",
            "prompt": "inspect",
            "cwd": "/home/u/.swarm-service/snapshots/run-111-222"
        });
        let t2 = json!({
            "id": "walk",
            "model": "sonnet",
            "provider": "claude",
            "prompt": "inspect",
            "cwd": "/home/u/.swarm-service/snapshots/run-999-888"
        });
        assert_eq!(task_key(&t1), task_key(&t2));
        let prior = json!({
            "ok": true,
            "key": task_key(&t1),
            "cwd": "/home/u/.swarm-service/snapshots/run-111-222"
        });
        assert!(same_definition(&prior, &t2));

        #[cfg(windows)]
        assert_eq!(
            crate::paths::run_scope_key(std::path::Path::new(r"C:\Users\Test\Run-1")),
            crate::paths::run_scope_key(std::path::Path::new(r"c:\users\test\run-1"))
        );
    }
}
