use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use regex::Regex;

pub fn lineage_alias(name: &str) -> &str {
    match name {
        "kimi-k-code" => "kimi-k",
        other => other,
    }
}

#[derive(Debug, Clone)]
pub struct ParsedLineage {
    pub lineage: String,
    pub version: Vec<Vec<u64>>,
}

pub fn parse_lineage(name: &str, suffix: &str) -> ParsedLineage {
    static SEG_RE: OnceLock<Regex> = OnceLock::new();
    let seg_re = SEG_RE.get_or_init(|| Regex::new(r"^([a-z]*)(\d+(?:\.\d+)*)$").unwrap());

    let mut base = name;
    let tag_suffix = format!("-{}", suffix.strip_prefix(':').unwrap_or(suffix));
    if !suffix.is_empty() && base.ends_with(suffix) {
        base = &base[..base.len() - suffix.len()];
    } else if !suffix.is_empty() && base.contains(':') && base.ends_with(&tag_suffix) {
        base = &base[..base.len() - tag_suffix.len()];
    }
    let (stem, tag) = match base.split_once(':') {
        Some((s, t)) => (s, Some(t)),
        None => (base, None),
    };
    let mut segments: Vec<&str> = stem.split('-').collect();
    if let Some(t) = tag {
        if !t.is_empty() {
            segments.push(t);
        }
    }
    let mut lineage = Vec::new();
    let mut version: Vec<Vec<u64>> = Vec::new();
    let mut merge_numeric = false;
    for seg in segments {
        let Some(caps) = seg_re.captures(seg) else {
            lineage.push(seg);
            merge_numeric = false;
            continue;
        };
        let prefix = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let digits = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if !prefix.is_empty() {
            lineage.push(prefix);
        }
        let numbers: Vec<u64> = digits
            .split('.')
            .filter_map(|p| p.parse::<u64>().ok())
            .collect();
        let pure_numeric =
            prefix.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()) && seg.len() < 4;
        if pure_numeric && merge_numeric {
            if let (Some(last), Some(&first)) = (version.last_mut(), numbers.first()) {
                last.push(first);
            }
        } else {
            version.push(numbers);
        }
        merge_numeric = pure_numeric;
    }
    let joined = lineage.join("-");
    ParsedLineage {
        lineage: lineage_alias(&joined).to_string(),
        version,
    }
}

pub fn cmp_int_arrays(x: &[u64], y: &[u64]) -> i32 {
    let n = x.len().max(y.len());
    for i in 0..n {
        let a = x.get(i).copied().unwrap_or(0);
        let b = y.get(i).copied().unwrap_or(0);
        if a != b {
            return if a > b { 1 } else { -1 };
        }
    }
    0
}

pub fn cmp_versions(a: &[Vec<u64>], b: &[Vec<u64>]) -> Option<i32> {
    let n = a.len().min(b.len());
    for i in 0..n {
        let c = cmp_int_arrays(&a[i], &b[i]);
        if c != 0 {
            return Some(c);
        }
    }
    if a.len() == b.len() { Some(0) } else { None }
}

#[derive(Debug, Clone)]
pub struct FamilyMember {
    pub model: String,
    pub superseded_by: Option<String>,
}

pub fn collapse_families(models: &[String], suffix: &str) -> Vec<FamilyMember> {
    let parsed: Vec<(&String, ParsedLineage)> = models
        .iter()
        .map(|m| (m, parse_lineage(m, suffix)))
        .collect();
    parsed
        .iter()
        .enumerate()
        .map(|(idx, (m, p))| {
            let mut best: Option<(&String, &ParsedLineage)> = None;
            for (j, (om, op)) in parsed.iter().enumerate() {
                if j == idx || op.lineage != p.lineage {
                    continue;
                }
                let Some(c) = cmp_versions(&op.version, &p.version) else {
                    continue;
                };
                if c <= 0 {
                    continue;
                }
                let better = match best {
                    None => true,
                    Some((_, bp)) => cmp_versions(&op.version, &bp.version).is_some_and(|x| x < 0),
                };
                if better {
                    best = Some((om, op));
                }
            }
            FamilyMember {
                model: (*m).clone(),
                superseded_by: best.map(|(om, _)| (*om).clone()),
            }
        })
        .collect()
}

pub fn visible_models(
    members: &[FamilyMember],
    is_denylisted: impl Fn(&str) -> bool,
) -> Vec<String> {
    let by_name: HashMap<&str, &FamilyMember> =
        members.iter().map(|m| (m.model.as_str(), m)).collect();
    members
        .iter()
        .filter(|m| {
            if is_denylisted(&m.model) {
                return false;
            }
            let mut seen = HashSet::new();
            seen.insert(m.model.as_str());
            let mut cur = m.superseded_by.as_deref();
            while let Some(next_name) = cur {
                if !seen.insert(next_name) {
                    break;
                }
                let Some(next) = by_name.get(next_name) else {
                    break;
                };
                if !is_denylisted(&next.model) {
                    return false;
                }
                cur = next.superseded_by.as_deref();
            }
            true
        })
        .map(|m| m.model.clone())
        .collect()
}

/// Port of `providerQualifiedModels` (`src/discovery.mjs`).
pub fn provider_qualified_models(provider: &str, rows: &[serde_json::Value]) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    for r in rows {
        let Some(mut obj) = r.as_object().cloned() else {
            continue;
        };
        if obj
            .get("model")
            .and_then(serde_json::Value::as_str)
            .is_none_or(|s| s.is_empty())
        {
            continue;
        }
        obj.entry("provider".to_string())
            .or_insert_with(|| serde_json::Value::String(provider.to_string()));
        out.push(serde_json::Value::Object(obj));
    }
    out
}

/// Port of `mergeProviderModelCaches` (`src/discovery.mjs`): dedupes by `identity_key`.
pub fn merge_provider_model_caches(lists: &[Vec<serde_json::Value>]) -> Vec<serde_json::Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for list in lists {
        for row in list {
            let key = crate::contracts::identity_key(row);
            if seen.insert(key) {
                out.push(row.clone());
            }
        }
    }
    out
}

/// Port of `collapseRoster` (`src/discovery.mjs`): stamps `supersededBy` per provider.
pub fn collapse_roster(rows: &[serde_json::Value], cloud_suffix: &str) -> Vec<serde_json::Value> {
    let mut by_provider: HashMap<String, Vec<String>> = HashMap::new();
    for r in rows {
        let Some(m) = r.get("model").and_then(serde_json::Value::as_str) else {
            continue;
        };
        let p = r
            .get("provider")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("ollama")
            .to_string();
        let entry = by_provider.entry(p).or_default();
        if !entry.iter().any(|x| x == m) {
            entry.push(m.to_string());
        }
    }
    let mut sup_map: HashMap<(String, String), Option<String>> = HashMap::new();
    for (p, names) in by_provider {
        let suf = if p == "ollama" { cloud_suffix } else { "" };
        for fm in collapse_families(&names, suf) {
            sup_map.insert((p.clone(), fm.model), fm.superseded_by);
        }
    }
    rows.iter()
        .map(|r| {
            let mut copy = r.clone();
            if let (Some(obj), Some(m)) = (copy.as_object_mut(), r.get("model").and_then(serde_json::Value::as_str)) {
                let p = r
                    .get("provider")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("ollama")
                    .to_string();
                if let Some(Some(by)) = sup_map.get(&(p, m.to_string())) {
                    obj.insert("supersededBy".to_string(), serde_json::Value::String(by.clone()));
                } else {
                    obj.remove("supersededBy");
                }
            }
            copy
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collapse_families_chains_versions_and_aliases() {
        let models = vec![
            "kimi-k2.5:cloud".to_string(),
            "kimi-k2.7-code:cloud".to_string(),
        ];
        let fam = collapse_families(&models, ":cloud");
        assert_eq!(fam[0].superseded_by.as_deref(), Some("kimi-k2.7-code:cloud"));
        assert_eq!(fam[1].superseded_by, None);
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;

    #[test]
    fn collapse_families_handles_kimi_alias_and_glm_flash_vs_base() {
        let models = vec![
            "kimi-k2.5:cloud".to_string(),
            "kimi-for-coding:cloud".to_string(),
            "glm-5:cloud".to_string(),
            "glm-5-flash:cloud".to_string(),
            "glm-5.3-flash:cloud".to_string(),
        ];
        let fam = collapse_families(&models, ":cloud");
        let glm_flash = fam.iter().find(|m| m.model == "glm-5-flash:cloud").unwrap();
        assert_eq!(glm_flash.superseded_by.as_deref(), Some("glm-5.3-flash:cloud"));
        let glm_base = fam.iter().find(|m| m.model == "glm-5:cloud").unwrap();
        assert!(glm_base.superseded_by.is_none(), "flash must not supersede base");
    }

    #[test]
    fn collapse_families_handles_claude_dash_versions_and_date_stamps() {
        let models = vec![
            "claude-sonnet-4-5-20250929".to_string(),
            "claude-sonnet-4-6".to_string(),
            "claude-haiku-4-5-20251001".to_string(),
        ];
        let fam = collapse_families(&models, ":cloud");
        let s45 = fam.iter().find(|m| m.model == "claude-sonnet-4-5-20250929").unwrap();
        assert_eq!(s45.superseded_by.as_deref(), Some("claude-sonnet-4-6"));
        let h45 = fam.iter().find(|m| m.model == "claude-haiku-4-5-20251001").unwrap();
        assert!(h45.superseded_by.is_none());
    }

    #[test]
    fn visible_models_resurfaces_elder_when_successor_is_denylisted() {
        let models = vec![
            "gpt-5.6-luna".to_string(),
            "gpt-6.2-sol".to_string(),
        ];
        let fam = collapse_families(&models, ":cloud");
        let vis = visible_models(&fam, |m| m == "gpt-6.2-sol");
        assert!(vis.iter().any(|m| m == "gpt-5.6-luna"), "elder must resurface when successor denylisted; got: {vis:?}");
        assert!(!vis.iter().any(|m| m == "gpt-6.2-sol"));
    }
}
