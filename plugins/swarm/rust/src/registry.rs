use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::error::Error;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestEntry {
    pub name: String,
    pub scope: &'static str,
    pub path: PathBuf,
    pub goal: String,
    pub collision: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRef {
    pub path: PathBuf,
    pub source: &'static str,
}

/// UTF-16 code unit ordering, matching JavaScript's `<` / `>` string comparison.
pub fn cmp_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

pub fn is_path_ref(r: &str) -> bool {
    r.contains('/') || r.contains('\\') || r.to_ascii_lowercase().ends_with(".json")
}

pub fn is_valid_name(r: &str) -> bool {
    let mut chars = r.bytes();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn registry_dirs(cwd: &Path, state_dir: &Path) -> [(&'static str, PathBuf); 2] {
    [
        ("local", cwd.join(".swarm").join("manifests")),
        ("global", state_dir.join("manifests")),
    ]
}

fn strip_json_suffix(name: &str) -> Option<&str> {
    let bytes = name.as_bytes();
    if bytes.len() >= 5 && bytes[bytes.len() - 5..].eq_ignore_ascii_case(b".json") {
        Some(&name[..name.len() - 5])
    } else {
        None
    }
}

pub fn saved_names(cwd: &Path, state_dir: &Path) -> Vec<(&'static str, String, PathBuf)> {
    let mut names = Vec::new();
    for (scope, dir) in registry_dirs(cwd, state_dir) {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(s) = file_name.to_str() else {
                continue;
            };
            if let Some(stem) = strip_json_suffix(s) {
                names.push((scope, stem.to_string(), dir.join(s)));
            }
        }
    }
    names
}

fn strip_markdown_fence(text: &str) -> &str {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest);
        if let Some(inner) = rest.strip_suffix("```") {
            return inner.trim();
        }
    }
    text
}

fn peek_goal(path: &Path) -> String {
    let Ok(text) = fs::read_to_string(path) else {
        return "(unreadable)".to_string();
    };
    let Ok(val) = serde_json::from_str::<Value>(strip_markdown_fence(&text)) else {
        return "(unreadable)".to_string();
    };
    if !val.is_object() {
        return "(unreadable)".to_string();
    }
    match val.get("goal").and_then(Value::as_str) {
        Some(g) => g.to_string(),
        None => String::new(),
    }
}

pub fn list_manifests(cwd: &Path, state_dir: &Path) -> Vec<ManifestEntry> {
    let mut entries: Vec<ManifestEntry> = saved_names(cwd, state_dir)
        .into_iter()
        .map(|(scope, name, path)| {
            let goal = peek_goal(&path);
            ManifestEntry {
                name,
                scope,
                path,
                goal,
                collision: false,
            }
        })
        .collect();

    let mut counts: HashMap<String, usize> = HashMap::new();
    for e in &entries {
        *counts.entry(e.name.clone()).or_insert(0) += 1;
    }
    for e in &mut entries {
        if counts.get(&e.name).copied().unwrap_or(0) > 1 {
            e.collision = true;
        }
    }
    entries.sort_by(|a, b| cmp_utf16(&a.name, &b.name).then_with(|| a.scope.cmp(b.scope)));
    entries
}

pub fn resolve_ref(r: &str, cwd: &Path, state_dir: &Path) -> Result<ResolvedRef, Error> {
    if is_path_ref(r) {
        let p = Path::new(r);
        let full = if p.is_absolute() {
            p.to_path_buf()
        } else {
            cwd.join(p)
        };
        return Ok(ResolvedRef {
            path: full,
            source: "path",
        });
    }
    if !is_valid_name(r) {
        return Err(Error::new(format!(
            "'{r}' is not a valid manifest name — names use [A-Za-z0-9._-] and start with a letter or digit; for a file, pass a path ending in .json"
        )));
    }
    let hits: Vec<(&'static str, PathBuf)> = registry_dirs(cwd, state_dir)
        .into_iter()
        .map(|(scope, dir)| (scope, dir.join(format!("{r}.json"))))
        .filter(|(_, p)| p.exists())
        .collect();
    if hits.len() > 1 {
        let lines: Vec<String> = hits
            .iter()
            .map(|(scope, p)| format!("    {} ({scope})", p.display()))
            .collect();
        return Err(Error::new(format!(
            "manifest name '{r}' exists in both scopes — disambiguate with an explicit path:\n{}",
            lines.join("\n")
        )));
    }
    if hits.is_empty() {
        let saved = saved_names(cwd, state_dir);
        let listing = if saved.is_empty() {
            "(none saved — save one as <cwd>/.swarm/manifests/<name>.json or ~/.swarm/manifests/<name>.json)".to_string()
        } else {
            let items: Vec<String> = saved
                .iter()
                .map(|(scope, name, _)| format!("{name} ({scope})"))
                .collect();
            format!("saved manifests: {}", items.join(", "))
        };
        return Err(Error::new(format!("no saved manifest named '{r}' — {listing}")));
    }
    let (source, path) = hits.into_iter().next().unwrap();
    Ok(ResolvedRef { path, source })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_and_name_predicates() {
        assert!(is_path_ref("a/b"));
        assert!(is_path_ref(r"a\b"));
        assert!(is_path_ref("foo.JSON"));
        assert!(!is_path_ref("audit-1.2_a"));
        assert!(is_valid_name("audit-1.2_a"));
        assert!(!is_valid_name("-bad"));
        assert!(!is_valid_name(""));
    }

    #[test]
    fn utf16_order_matches_js() {
        // U+E000 (BMP, UTF-16 0xE000) sorts AFTER U+1F600 (surrogate 0xD83D 0xDE00) in JS,
        // whereas UTF-8 byte order puts U+E000 (0xEE) BEFORE U+1F600 (0xF0).
        assert_eq!(cmp_utf16("\u{1F600}", "\u{E000}"), Ordering::Less);
    }

    #[test]
    fn strip_suffix_handles_multibyte_and_fence_strips_json() {
        assert_eq!(strip_json_suffix("café.txt"), None);
        assert_eq!(strip_json_suffix("café.JSON"), Some("café"));
        assert_eq!(strip_markdown_fence("```json\n{\"goal\":\"ok\"}\n```"), "{\"goal\":\"ok\"}");
    }
}
