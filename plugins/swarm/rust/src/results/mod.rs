pub mod closing_block;
pub mod lock;
pub mod log;
pub mod render;
pub mod store;

use std::path::Path;

use crate::paths;
pub use store::{kept_worktrees_on_disk, waiver_path};

fn normalise_home(home: &Path) -> String {
    paths::slash_trim(&home.to_string_lossy()).to_ascii_lowercase()
}

fn last_anchor_index(segments: &[&str]) -> Option<usize> {
    segments
        .iter()
        .rposition(|s| s.eq_ignore_ascii_case("runs") || s.eq_ignore_ascii_case("output"))
}

fn anchor_recognised(segments: &[&str], idx: usize, home: &Path) -> bool {
    if idx == 0 {
        return false;
    }
    if segments[idx - 1].eq_ignore_ascii_case(".swarm") {
        return true;
    }
    let prefix = segments[..idx]
        .join("/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    !prefix.is_empty() && prefix == normalise_home(home)
}

fn anchor_tail(segments: &[&str], idx: usize) -> Option<String> {
    if segments.len() - idx - 1 >= 2 {
        Some(format!("{}/{}", segments[idx + 1], segments[idx + 2]))
    } else {
        None
    }
}

/// Port of `anchorPath` from `src/results.mjs:99-110`.
pub fn anchor_path(p: &str, home: &Path) -> Option<String> {
    let t = p.trim();
    if t.is_empty() || t == "." {
        return None;
    }
    let normalised = paths::slash_trim(t);
    let segments: Vec<&str> = normalised.split('/').collect();
    let Some(idx) = last_anchor_index(&segments) else {
        return Some(normalised);
    };
    let is_runs = segments[idx].eq_ignore_ascii_case("runs");
    if !is_runs && !anchor_recognised(&segments, idx, home) {
        return Some(normalised);
    }
    Some(anchor_tail(&segments, idx).unwrap_or(normalised))
}
