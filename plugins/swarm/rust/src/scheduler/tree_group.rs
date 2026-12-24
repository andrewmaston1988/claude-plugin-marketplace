//! Which leaves share one worktree, and which of them checks and collects it.

use std::collections::HashMap;

use serde_json::Value;

use crate::manifest::relations::reaches;
use crate::scheduler::launch::tree_name;

#[derive(Default)]
pub struct TreeGroups {
    members: HashMap<String, Vec<String>>,
    owners: HashMap<String, String>,
}

impl TreeGroups {
    /// Group the current task list. Fan-out children join their parent's tree once expanded.
    pub fn of(tasks: &[Value]) -> Self {
        let mut members: HashMap<String, Vec<String>> = HashMap::new();
        for t in tasks {
            if let (Some(name), Some(id)) = (tree_name(t), t.get("id").and_then(Value::as_str)) {
                members.entry(name).or_default().push(id.to_string());
            }
        }
        let mut owners = HashMap::new();
        for (name, ids) in &members {
            // The member no other member runs after: only it sees the tree's final state.
            let owner = ids
                .iter()
                .find(|id| !ids.iter().any(|other| other != *id && reaches(tasks, other.as_str(), id.as_str())))
                .cloned()
                .or_else(|| ids.last().cloned())
                .unwrap_or_default();
            owners.insert(name.clone(), owner);
        }
        Self { members, owners }
    }

    pub fn members_of(&self, name: &str) -> &[String] {
        self.members.get(name).map(Vec::as_slice).unwrap_or(&[])
    }

    pub fn owns(&self, name: &str, id: &str) -> bool {
        self.owners.get(name).is_some_and(|owner| owner == id)
    }

    /// The tree this task works in, if any.
    pub fn tree_of(&self, id: &str) -> Option<&str> {
        self.members
            .iter()
            .find(|(_, ids)| ids.iter().any(|m| m.as_str() == id))
            .map(|(name, _)| name.as_str())
    }
}
