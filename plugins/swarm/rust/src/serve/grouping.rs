use std::sync::OnceLock;

use regex::Regex;

#[derive(Debug, Clone)]
pub struct ProjectGrouping {
    plain: Vec<String>,
    common_prefix: String,
}

fn norm_key(k: &str) -> String {
    static WT_RE: OnceLock<Regex> = OnceLock::new();
    static SW_RE: OnceLock<Regex> = OnceLock::new();
    let wt = WT_RE.get_or_init(|| Regex::new(r"-\.(?:claude-)?worktrees-").unwrap());
    let sw = SW_RE.get_or_init(|| Regex::new(r"-\.swarm[^-]*").unwrap());
    let step1 = wt.replace_all(k, "-");
    sw.replace_all(&step1, "").into_owned()
}

/// Port of `projectGrouping(keys)` (`src/serve/grouping.mjs:4-24`).
pub fn project_grouping(keys: &[String]) -> ProjectGrouping {
    static SKIP_RE: OnceLock<Regex> = OnceLock::new();
    static ROOT_RE: OnceLock<Regex> = OnceLock::new();
    let skip = SKIP_RE.get_or_init(|| Regex::new(r"\.(?:claude-)?worktrees|\.swarm").unwrap());
    let root = ROOT_RE.get_or_init(|| Regex::new(r"^[A-Za-z]--").unwrap());

    let plain: Vec<String> = keys
        .iter()
        .filter(|k| !skip.is_match(k))
        .cloned()
        .collect();
    let rooted: Vec<&String> = plain.iter().filter(|k| root.is_match(k)).collect();
    let mut cp = rooted.first().map(|s| (*s).clone()).unwrap_or_default();
    for k in &rooted {
        let mut len = 0;
        for (a, b) in cp.chars().zip(k.chars()) {
            if a != b {
                break;
            }
            len += a.len_utf8();
        }
        cp.truncate(len);
    }
    let common_prefix = if rooted.iter().any(|k| k.as_str() == cp.as_str()) {
        format!("{cp}-")
    } else if let Some(idx) = cp.rfind('-') {
        cp[..=idx].to_string()
    } else {
        String::new()
    };
    ProjectGrouping {
        plain,
        common_prefix,
    }
}

impl ProjectGrouping {
    pub fn group_of(&self, k: &str) -> String {
        let n = norm_key(k);
        let mut best: Option<&str> = None;
        for p in &self.plain {
            let matches = n == *p
                || (n.len() > p.len()
                    && n.starts_with(p.as_str())
                    && n.as_bytes()[p.len()] == b'-');
            if matches && best.is_none_or(|b| p.len() > b.len()) {
                best = Some(p.as_str());
            }
        }
        best.unwrap_or(k).to_string()
    }

    pub fn label_of(&self, g: &str) -> String {
        let l = g.strip_prefix(&self.common_prefix).unwrap_or(g);
        if !l.is_empty() {
            return l.to_string();
        }
        g.split('-')
            .rfind(|s| !s.is_empty())
            .unwrap_or(g)
            .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_worktrees_and_strips_common_prefix() {
        let keys = vec![
            "C--code-alpha".to_string(),
            "C--code-beta".to_string(),
            "C--code-.worktrees-alpha-feat".to_string(),
        ];
        let g = project_grouping(&keys);
        assert_eq!(g.group_of("C--code-.worktrees-alpha-feat"), "C--code-alpha");
        assert_eq!(g.label_of("C--code-alpha"), "alpha");
        assert_eq!(g.label_of("C--code-beta"), "beta");
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;

    #[test]
    fn grouping_handles_longest_prefix_and_lone_key() {
        let g = project_grouping(&[
            "C--code-claude".to_string(),
            "C--code-claude-plugin-marketplace".to_string(),
            "C--code-.worktrees-claude-plugin-marketplace-feat".to_string(),
        ]);
        assert_eq!(
            g.group_of("C--code-.worktrees-claude-plugin-marketplace-feat"),
            "C--code-claude-plugin-marketplace"
        );

        let lone = project_grouping(&["C--code-solo".to_string()]);
        assert_eq!(lone.group_of("C--code-solo"), "C--code-solo");
        assert!(!lone.label_of("C--code-solo").is_empty());
    }
}
