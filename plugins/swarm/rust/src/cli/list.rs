use std::env;
use std::path::Path;

use crate::error::Error;
use crate::registry::list_manifests;
use crate::ui;

pub fn run(state_dir: &Path) -> Result<i32, Error> {
    let cwd = env::current_dir()?;
    let entries = list_manifests(&cwd, state_dir);
    if entries.is_empty() {
        ui::out("no saved manifests — save one as <cwd>/.swarm/manifests/<name>.json or ~/.swarm/manifests/<name>.json");
        return Ok(0);
    }
    for e in entries {
        let prefix = if e.collision { "⚠ collision: " } else { "" };
        let goal = if e.goal.is_empty() {
            String::new()
        } else {
            format!("{} — ", e.goal)
        };
        ui::out(&format!(
            "{prefix}{}  ({})  {goal}{}",
            e.name,
            e.scope,
            e.path.display()
        ));
    }
    Ok(0)
}
