use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use crate::markers::{session_dir, with_session_write};
use crate::paths;
use crate::roots::normalize_for_compare;

const PORT_VERBS: &[&str] = &["commit", "merge", "cherry-pick", "rebase", "am", "pull"];

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn take_arg(b: &[u8], i: usize) -> Option<usize> {
    if i >= b.len() {
        return None;
    }
    if b[i] == b'"' || b[i] == b'\'' {
        let q = b[i];
        let mut j = i + 1;
        while j < b.len() && b[j] != q {
            j += 1;
        }
        return (j < b.len() && j > i + 1).then_some(j + 1);
    }
    let mut j = i;
    while j < b.len() && !b[j].is_ascii_whitespace() {
        j += 1;
    }
    (j > i).then_some(j)
}

/// Hand-rolled port of `PORT_RE` (`src/port-nudge.mjs:24`) with trailing `(?![\w-])`.
pub fn port_re(command: &str) -> bool {
    let b = command.as_bytes();
    let mut i = 0;
    while i + 3 <= b.len() {
        let prev_ok = i == 0 || !is_word_byte(b[i - 1]);
        let next_ok = i + 3 == b.len() || !is_word_byte(b[i + 3]);
        if prev_ok && next_ok && &b[i..i + 3] == b"git" {
            let mut j = i + 3;
            loop {
                let ws_start = j;
                j = skip_ws(b, j);
                if j == ws_start || j >= b.len() {
                    break;
                }
                if j + 2 <= b.len()
                    && (&b[j..j + 2] == b"-C" || &b[j..j + 2] == b"-c")
                    && j + 2 < b.len()
                    && b[j + 2].is_ascii_whitespace()
                {
                    let is_big_c = b[j + 1] == b'C';
                    let arg_start = skip_ws(b, j + 2);
                    let next = if is_big_c {
                        take_arg(b, arg_start)
                    } else {
                        let mut k = arg_start;
                        while k < b.len() && !b[k].is_ascii_whitespace() {
                            k += 1;
                        }
                        (k > arg_start).then_some(k)
                    };
                    if let Some(end) = next {
                        j = end;
                        continue;
                    }
                    break;
                }
                for verb in PORT_VERBS {
                    let vb = verb.as_bytes();
                    if j + vb.len() <= b.len() && &b[j..j + vb.len()] == vb {
                        let after = j + vb.len();
                        let end_ok = after == b.len()
                            || (!is_word_byte(b[after]) && b[after] != b'-');
                        if end_ok {
                            return true;
                        }
                    }
                }
                break;
            }
        }
        i += 1;
    }
    false
}

pub fn porting_tree(command: &str, cwd: &Path) -> PathBuf {
    static LEADING_CD: OnceLock<Regex> = OnceLock::new();
    static C_FLAG: OnceLock<Regex> = OnceLock::new();
    let cd_re = LEADING_CD.get_or_init(|| {
        Regex::new(r#"^\s*cd\s+(?:"([^"]*)"|'([^']*)'|(\S+))\s*(?:&&|;)"#).unwrap()
    });
    let c_re =
        C_FLAG.get_or_init(|| Regex::new(r#"(?:^|\s)-C\s+(?:"([^"]*)"|'([^']*)'|(\S+))"#).unwrap());

    let base = if let Some(cap) = cd_re.captures(command) {
        let p = cap
            .get(1)
            .or_else(|| cap.get(2))
            .or_else(|| cap.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        paths::clean_absolute(&cwd.join(p))
    } else {
        cwd.to_path_buf()
    };

    let mut found: HashMap<String, PathBuf> = HashMap::new();
    for cap in c_re.captures_iter(command) {
        let p = cap
            .get(1)
            .or_else(|| cap.get(2))
            .or_else(|| cap.get(3))
            .map(|m| m.as_str())
            .unwrap_or("");
        if p.is_empty() {
            continue;
        }
        let abs = paths::clean_absolute(&base.join(p));
        found.insert(normalize_for_compare(&abs.to_string_lossy()), abs);
    }
    if found.len() == 1 {
        found.into_values().next().unwrap()
    } else {
        base
    }
}

pub fn named_swarm_branches(command: &str, prefix: &str) -> Vec<String> {
    let escaped = regex::escape(prefix);
    let Ok(re) = Regex::new(&format!(r#"\b{escaped}[^\s"'`:~^]+"#)) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for m in re.find_iter(command) {
        let name = m.as_str().trim_end_matches([')', ',', ';', '.']);
        if name.len() > prefix.len() && seen.insert(name.to_string()) {
            out.push(name.to_string());
        }
    }
    out
}

pub fn touched_path(home: &Path, session_id: &str) -> PathBuf {
    session_dir(home, session_id).join("port-touched")
}

fn legacy_touched_path(home: &Path, session_id: &str) -> Option<PathBuf> {
    if session_id.is_empty()
        || session_id.contains(['/', '\\'])
        || session_id.contains("..")
    {
        return None;
    }
    Some(home.join(format!(".port-touched-{session_id}")))
}

pub fn record_touched(home: &Path, session_id: &str, branches: &[String]) {
    if branches.is_empty() {
        return;
    }
    let path = touched_path(home, session_id);
    let line = format!("{}\n", branches.join("\n"));
    let _ = with_session_write(home, session_id, || {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
        file.write_all(line.as_bytes())?;
        let _ = fs::metadata(&path);
        Ok(())
    });
}

pub fn read_touched(home: &Path, session_id: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut paths = vec![touched_path(home, session_id)];
    if let Some(leg) = legacy_touched_path(home, session_id) {
        paths.push(leg);
    }
    for p in paths {
        if let Ok(text) = fs::read_to_string(p) {
            for line in text.lines().filter(|l| !l.is_empty()) {
                if seen.insert(line.to_string()) {
                    out.push(line.to_string());
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_re_matches_verbs_and_rejects_compound_subcommands() {
        assert!(port_re("git commit -m hi"));
        assert!(port_re("git -C \"C:/my repo\" cherry-pick abc123"));
        assert!(port_re("git -c user.name=a merge swarm/abc/leaf"));
        assert!(port_re("cd repo && git rebase main"));
        assert!(!port_re("git commit-tree abc"));
        assert!(!port_re("git merge-base main HEAD"));
        assert!(!port_re("git merge-tree --write-tree a b"));
        assert!(!port_re("git status"));
    }

    #[test]
    fn named_swarm_branches_extracts_and_trims_punctuation() {
        let got = named_swarm_branches("git cherry-pick swarm/abc/leaf-1, (swarm/abc/leaf-2).", "swarm/");
        assert_eq!(got, vec!["swarm/abc/leaf-1", "swarm/abc/leaf-2"]);
    }
}
