use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::wsl::paths::{is_windows_path, rewrite_path_text, win_to_wsl, wsl_to_win};

#[derive(Debug, Clone)]
pub struct RepoEntry {
    pub logical: String,
    pub requester: String,
    pub physical: String,
    pub snapshot: Option<String>,
}

fn slash(p: &str) -> String {
    p.replace('\\', "/")
}

fn is_unc(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 2 && (b[0] == b'/' || b[0] == b'\\') && (b[1] == b'/' || b[1] == b'\\')
}

fn is_absolute(p: &str) -> bool {
    is_windows_path(p) || (is_unc(p) && p.len() >= 3) || p.starts_with('/')
}

fn parse_wsl_share(p: &str) -> Option<(String, String, usize)> {
    if !is_unc(p) {
        return None;
    }
    let rest = &p[2..];
    let sep_idx = rest.find(['/', '\\'])?;
    let host = &rest[..sep_idx];
    if !host.eq_ignore_ascii_case("wsl$") && !host.eq_ignore_ascii_case("wsl.localhost") {
        return None;
    }
    let after_host = &rest[sep_idx + 1..];
    let (distro, end_rel) = match after_host.find(['/', '\\']) {
        Some(idx) => (&after_host[..idx], idx),
        None => (after_host, after_host.len()),
    };
    if distro.is_empty() {
        return None;
    }
    let consumed = 2 + sep_idx + 1 + end_rel;
    Some((host.to_string(), distro.to_string(), consumed))
}

fn is_path_field(field: &str) -> bool {
    matches!(
        field,
        "cwd" | "manifest" | "repo" | "path" | "paths" | "dir" | "allowedRoots"
    ) || field.ends_with("Dir")
        || field.ends_with("Root")
        || field.ends_with("Path")
}

pub(crate) fn suffix_under(path: &str, root: &str) -> Option<String> {
    let case_insensitive = is_windows_path(root) || is_unc(root);
    let norm = |s: &str| {
        let sl = slash(s);
        if case_insensitive {
            sl.to_ascii_lowercase()
        } else {
            sl
        }
    };
    let norm_root = norm(root).trim_end_matches('/').to_string();
    let cand = norm(path);
    if cand == norm_root || cand.starts_with(&format!("{norm_root}/")) {
        let orig = slash(path);
        Some(orig[norm_root.len()..].to_string())
    } else {
        None
    }
}

pub(crate) fn append_path(root: &str, suffix: &str) -> String {
    if suffix.is_empty() {
        return root.to_string();
    }
    let sep = if root.contains('\\') { "\\" } else { "/" };
    let base = root.trim_end_matches(['/', '\\']);
    format!("{base}{}", suffix.replace('/', sep))
}

/// Port of `createPathTranslator` (`src/wsl/translate.mjs:46-119`).
pub struct PathTranslator {
    entries: Vec<RepoEntry>,
    distro: Option<String>,
    mount_root: String,
    spellings: HashMap<String, String>,
    windows_requester: bool,
    share_host: String,
}

impl PathTranslator {
    pub fn new(entries: Vec<RepoEntry>, distro: Option<String>, mount_root: Option<String>) -> Self {
        let mut this = Self {
            entries: entries.clone(),
            distro,
            mount_root: mount_root.unwrap_or_else(|| "/mnt".to_string()),
            spellings: HashMap::new(),
            windows_requester: false,
            share_host: "wsl.localhost".to_string(),
        };
        for e in &entries {
            this.remember(&e.requester, &e.physical);
            if let Some(ref snap) = e.snapshot {
                this.remember(&e.requester, snap);
            }
        }
        this
    }

    pub fn remember(&mut self, path: &str, physical: &str) {
        if let Some((host, _, _)) = parse_wsl_share(path) {
            self.windows_requester = true;
            self.share_host = host;
        } else if is_windows_path(path) {
            self.windows_requester = true;
        }
        if slash(physical) != slash(path) && !self.spellings.contains_key(physical) {
            self.spellings
                .insert(physical.to_string(), path.to_string());
        }
    }

    pub fn source_path(&mut self, path: &str) -> String {
        let local = if let Some((_, d, consumed)) = parse_wsl_share(path)
            && self
                .distro
                .as_deref()
                .is_some_and(|want| want.eq_ignore_ascii_case(&d))
        {
            let tail = slash(&path[consumed..]);
            if tail.is_empty() {
                "/".to_string()
            } else {
                tail
            }
        } else {
            win_to_wsl(path, &self.mount_root)
        };
        self.remember(path, &local);
        local
    }

    pub fn inbound_path(&mut self, path: &str, use_snapshot: bool) -> String {
        if !is_absolute(path) {
            return path.to_string();
        }
        let logical = wsl_to_win(path, &self.mount_root).unwrap_or_else(|| path.to_string());
        let mut best: Option<(&RepoEntry, String)> = None;
        for entry in &self.entries {
            if let Some(suffix) = suffix_under(&logical, &entry.logical)
                && best
                    .as_ref()
                    .is_none_or(|(b, _)| entry.logical.len() > b.logical.len())
            {
                best = Some((entry, suffix));
            }
        }
        let local = if let Some((entry, suffix)) = best {
            let root = if use_snapshot {
                entry.snapshot.as_deref().unwrap_or(&entry.physical)
            } else {
                &entry.physical
            };
            append_path(root, &suffix)
        } else {
            self.source_path(path)
        };
        self.remember(path, &local);
        local
    }

    pub fn outbound_path(&self, path: &str) -> String {
        if (!path.starts_with('/') && !is_windows_path(path)) || parse_wsl_share(path).is_some() {
            return path.to_string();
        }
        let mut best: Option<(&String, &String, String)> = None;
        for (physical, logical) in &self.spellings {
            if let Some(suffix) = suffix_under(path, physical)
                && best.as_ref().is_none_or(|(bp, _, _)| physical.len() > bp.len())
            {
                best = Some((physical, logical, suffix));
            }
        }
        if let Some((_, logical, suffix)) = best {
            return append_path(logical, &suffix);
        }
        if !self.windows_requester {
            return path.to_string();
        }
        if let Some(windows) = wsl_to_win(path, &self.mount_root) {
            if let Some(spelling) = self
                .spellings
                .values()
                .find(|item| {
                    item.is_char_boundary(2)
                        && windows.is_char_boundary(2)
                        && item[..2].eq_ignore_ascii_case(&windows[..2])
                })
            {
                let rest = if spelling.contains('\\') {
                    windows[2..].to_string()
                } else {
                    slash(&windows[2..])
                };
                return format!("{}{rest}", &spelling[..2]);
            }
            return windows;
        }
        if let Some(ref d) = self.distro
            && path.starts_with('/')
        {
            return format!("\\\\{}\\{}{}", self.share_host, d, path.replace('/', "\\"));
        }
        path.to_string()
    }

    pub fn outbound_text(&self, text: &str) -> String {
        let roots: Vec<String> = self.spellings.keys().cloned().collect();
        rewrite_path_text(text, |p| self.outbound_path(p), &roots)
    }

    pub fn inbound_value(&mut self, value: &Value, field: &str) -> Value {
        match value {
            Value::String(s) => {
                let pf = is_path_field(field);
                if pf && !is_absolute(s) {
                    return Value::String(slash(s));
                }
                if is_absolute(s)
                    && (pf || !s.contains(['\r', '\n', '"', '\'', '`', '<', '>', '|']))
                {
                    return Value::String(self.inbound_path(s, true));
                }
                let roots: Vec<String> = self.entries.iter().map(|e| e.logical.clone()).collect();
                Value::String(rewrite_path_text(s, |p| self.inbound_path(p, true), &roots))
            }
            Value::Array(arr) => Value::Array(
                arr.iter()
                    .map(|item| self.inbound_value(item, field))
                    .collect(),
            ),
            Value::Object(map) => {
                let mut out = Map::new();
                for (k, v) in map {
                    let nk = if is_absolute(k) {
                        self.inbound_path(k, true)
                    } else {
                        k.clone()
                    };
                    out.insert(nk, self.inbound_value(v, k));
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }

    pub fn outbound_value(&self, value: &Value, field: &str) -> Value {
        match value {
            Value::String(s) => {
                let pf = is_path_field(field);
                if pf && !is_absolute(s) {
                    return Value::String(s.clone());
                }
                if is_absolute(s)
                    && (pf || !s.contains(['\r', '\n', '"', '\'', '`', '<', '>', '|']))
                {
                    return Value::String(self.outbound_path(s));
                }
                Value::String(self.outbound_text(s))
            }
            Value::Array(arr) => Value::Array(
                arr.iter()
                    .map(|item| self.outbound_value(item, field))
                    .collect(),
            ),
            Value::Object(map) => {
                let mut out = Map::new();
                for (k, v) in map {
                    let nk = if is_absolute(k) {
                        self.outbound_path(k)
                    } else {
                        k.clone()
                    };
                    out.insert(nk, self.outbound_value(v, k));
                }
                Value::Object(out)
            }
            other => other.clone(),
        }
    }
}

pub fn resolve_requester(base: &str, path: &str) -> String {
    if is_absolute(path) {
        return path.to_string();
    }
    if is_windows_path(base) || is_unc(base) {
        let b = base.trim_end_matches(['\\', '/']);
        let p = path.replace('/', "\\");
        return format!("{b}\\{p}");
    }
    Path::new(base)
        .join(path)
        .to_string_lossy()
        .into_owned()
}

pub fn normalize_wsl_path(p: &str) -> PathBuf {
    PathBuf::from(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_translator() -> PathTranslator {
        PathTranslator::new(
            vec![RepoEntry {
                logical: "C:/code/repo".to_string(),
                requester: r"C:\code\repo".to_string(),
                physical: "/home/u/code/repo".to_string(),
                snapshot: Some("/home/u/.swarm-service/snapshots/run-1".to_string()),
            }],
            Some("ubuntu".to_string()),
            Some("/mnt".to_string()),
        )
    }

    #[test]
    fn inbound_and_outbound_roundtrip_preserves_urls_and_prefix_boundaries() {
        let mut tr = sample_translator();
        assert_eq!(
            tr.inbound_path(r"C:\code\repo\src\main.rs", true),
            "/home/u/.swarm-service/snapshots/run-1/src/main.rs"
        );
        // C:/code/repo-other must NOT match C:/code/repo prefix
        assert_eq!(
            tr.inbound_path("C:/code/repo-other/a.rs", true),
            "/mnt/c/code/repo-other/a.rs"
        );
        // Outbound maps snapshot back to requester path
        assert_eq!(
            tr.outbound_path("/home/u/.swarm-service/snapshots/run-1/src/main.rs"),
            r"C:\code\repo\src\main.rs"
        );
    }

    #[test]
    fn inbound_maps_wsl_unc_share_to_linux_path() {
        let mut tr = sample_translator();
        assert_eq!(
            tr.inbound_path(r"\\wsl$\ubuntu\home\u\notes.md", false),
            "/home/u/notes.md"
        );
    }

    #[test]
    fn outbound_value_rewrites_nested_path_fields() {
        let tr = sample_translator();
        let val = json!({
            "cwd": "/home/u/.swarm-service/snapshots/run-1",
            "url": "https://example.com/a/b"
        });
        let out = tr.outbound_value(&val, "");
        assert_eq!(out["cwd"], json!(r"C:\code\repo"));
        assert_eq!(out["url"], json!("https://example.com/a/b"));
    }
}
