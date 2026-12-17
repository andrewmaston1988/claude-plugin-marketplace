use std::collections::{HashMap, HashSet};

use crate::leaf_ids::parse_clone_id;

/// The forEach a live task id belongs to: a clone, or any child spliced under one.
pub fn clone_tree_parent(id: &str) -> Option<&str> {
    let mut cut = id;
    loop {
        if let Some((parent, _)) = parse_clone_id(cut) {
            return Some(parent);
        }
        let Some(tilde) = cut.rfind('~') else {
            return None;
        };
        if tilde == 0 {
            return None;
        }
        cut = &cut[..tilde];
    }
}

/// Shared wave depth calculation for the statusline, dashboard, and scheduler.
pub fn wave_depths<T, FAfter, FParent>(
    tasks: &[T],
    id_of: impl Fn(&T) -> &str,
    after_of: FAfter,
    parent_of: FParent,
) -> HashMap<String, usize>
where
    FAfter: Fn(&T) -> &[String],
    FParent: Fn(&T) -> Option<&str>,
{
    let by_id: HashMap<&str, &T> = tasks.iter().map(|t| (id_of(t), t)).collect();
    let mut depth: HashMap<String, usize> = HashMap::new();
    let mut visiting: HashSet<String> = HashSet::new();

    fn depth_of<'a, T, FAfter, FParent>(
        id: &str,
        by_id: &HashMap<&'a str, &'a T>,
        after_of: &FAfter,
        parent_of: &FParent,
        depth: &mut HashMap<String, usize>,
        visiting: &mut HashSet<String>,
    ) -> usize
    where
        FAfter: Fn(&T) -> &[String],
        FParent: Fn(&T) -> Option<&str>,
    {
        if let Some(&d) = depth.get(id) {
            return d;
        }
        if visiting.contains(id) {
            return 0;
        }
        visiting.insert(id.to_string());
        let value = if let Some(&task) = by_id.get(id) {
            if let Some(parent) = parent_of(task).filter(|p| by_id.contains_key(p)) {
                depth_of(parent, by_id, after_of, parent_of, depth, visiting)
            } else {
                let mut max_d = 0;
                for dep in after_of(task) {
                    if by_id.contains_key(dep.as_str()) {
                        let d = depth_of(dep, by_id, after_of, parent_of, depth, visiting) + 1;
                        if d > max_d {
                            max_d = d;
                        }
                    }
                }
                max_d
            }
        } else {
            0
        };
        visiting.remove(id);
        depth.insert(id.to_string(), value);
        value
    }

    for task in tasks {
        depth_of(
            id_of(task),
            &by_id,
            &after_of,
            &parent_of,
            &mut depth,
            &mut visiting,
        );
    }
    depth
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wave_depths_handles_chains_parents_and_cycles() {
        struct Node {
            id: &'static str,
            after: Vec<String>,
            parent: Option<&'static str>,
        }
        let nodes = vec![
            Node { id: "a", after: vec![], parent: None },
            Node { id: "b", after: vec!["a".into()], parent: None },
            Node { id: "b[0]", after: vec!["a".into()], parent: Some("b") },
            Node { id: "c", after: vec!["b".into()], parent: None },
        ];
        let d = wave_depths(&nodes, |n| n.id, |n| &n.after, |n| n.parent);
        assert_eq!(d["a"], 0);
        assert_eq!(d["b"], 1);
        assert_eq!(d["b[0]"], 1);
        assert_eq!(d["c"], 2);
        assert_eq!(clone_tree_parent("b[0]~step"), Some("b"));
        assert_eq!(clone_tree_parent("plain"), None);
    }
}
