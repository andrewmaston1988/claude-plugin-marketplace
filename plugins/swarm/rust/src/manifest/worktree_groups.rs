use serde_json::Value;
use std::collections::{HashMap, HashSet};

use super::relations::reaches;
use super::task_policy::{is_shared_tree, resolve_worktree_name};

pub fn as_pos_int(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return (n >= 1).then_some(n);
    }
    if let Some(n) = v.as_u64() {
        return (n >= 1 && n <= i64::MAX as u64).then_some(n as i64);
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f.fract() == 0.0 && f >= 1.0 && f <= i64::MAX as f64 {
            return Some(f as i64);
        }
    }
    None
}

/// Port of `validateWorktreeGroups` (`src/manifest-relations.mjs:55-133`).
pub fn validate_worktree_groups(
    raw_tasks: &[Value],
    errors: &mut Vec<String>,
    label: &dyn Fn(&Value) -> String,
    runner_can_edit: Option<&dyn Fn(&Value) -> Option<bool>>,
) {
    let mut group_order: Vec<String> = Vec::new();
    let mut groups: HashMap<String, Vec<&Value>> = HashMap::new();
    for t in raw_tasks {
        let Some(n) = resolve_worktree_name(t, runner_can_edit).filter(|s| !s.is_empty()) else {
            continue;
        };
        if !groups.contains_key(&n) {
            group_order.push(n.clone());
        }
        groups.entry(n).or_default().push(t);
    }

    for name in &group_order {
        let members = &groups[name];
        let shared: Vec<&Value> = members.iter().copied().filter(|t| is_shared_tree(t)).collect();
        for t in &shared {
            if t.get("forEach").is_some() {
                errors.push(format!(
                    "{}: a forEach task cannot name the shared workspace \"{name}\" — clones run concurrently and would collide in one directory.\n    Drop \"workspace\" and each clone gets its own tree.",
                    label(t)
                ));
            }
        }
        for i in 0..members.len() {
            for j in (i + 1)..members.len() {
                let a = members[i];
                let b = members[j];
                let aid = a.get("id").and_then(Value::as_str).unwrap_or("");
                let bid = b.get("id").and_then(Value::as_str).unwrap_or("");
                if reaches(raw_tasks, aid, bid) || reaches(raw_tasks, bid, aid) {
                    continue;
                }
                errors.push(format!(
                    "tasks '{aid}' and '{bid}' share workspace \"{name}\" but neither runs before the other.\n    Tasks sharing a workspace must form a single ordered chain — add the missing\n    `after` so one waits for the other:\n        {{ \"id\": \"{bid}\", \"after\": [\"{aid}\"], \"workspace\": \"{name}\", … }}"
                ));
            }
        }

        let mut branches: HashSet<Option<&str>> = HashSet::new();
        for t in &shared {
            branches.insert(t.get("branch").and_then(Value::as_str));
        }
        if branches.len() > 1 {
            let named = shared
                .iter()
                .find_map(|t| t.get("branch").and_then(Value::as_str))
                .unwrap_or("");
            let desc: Vec<String> = shared
                .iter()
                .map(|t| {
                    let id = t.get("id").and_then(Value::as_str).unwrap_or("");
                    match t.get("branch").and_then(Value::as_str) {
                        Some(b) => format!("'{id}' → \"{b}\""),
                        None => format!("'{id}' → (derived)"),
                    }
                })
                .collect();
            errors.push(format!(
                "tasks sharing workspace \"{name}\" disagree on their branch: {}.\n    Every link of a shared workspace runs in ONE directory on ONE branch.\n    Give them all the same branch, or drop it from all of them:\n        \"workspace\": \"{name}\", \"branch\": \"{named}\"",
                desc.join(", ")
            ));
        }

        if shared.is_empty() {
            continue;
        }
        if let Some(clash) = members
            .iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(name.as_str()) && !is_shared_tree(t))
        {
            let cid = clash.get("id").and_then(Value::as_str).unwrap_or("");
            errors.push(format!(
                "shared worktree \"{name}\" collides with task '{cid}', which has its own private worktree of the same name — the two share one tree directory. Rename one."
            ));
        }
    }

    for (idx, t) in raw_tasks.iter().enumerate() {
        let Some(fe) = t.get("forEach") else {
            continue;
        };
        if resolve_worktree_name(t, runner_can_edit).is_none() {
            continue;
        }
        let Some(max_items) = fe.get("maxItems").and_then(as_pos_int) else {
            continue;
        };
        let tid = t.get("id").and_then(Value::as_str).unwrap_or("");
        for i in 0..max_items {
            let clone_name = format!("{tid}-{i}");
            if let Some((_, clash)) = raw_tasks.iter().enumerate().find(|(j, o)| {
                *j != idx && resolve_worktree_name(o, runner_can_edit).as_deref() == Some(&clone_name)
            }) {
                let cid = clash.get("id").and_then(Value::as_str).unwrap_or("");
                errors.push(format!(
                    "{}: forEach clone worktree \"{clone_name}\" would collide with task '{cid}', which already resolves to that same worktree name — rename '{cid}''s worktree.",
                    label(t)
                ));
            }
        }
    }
}
