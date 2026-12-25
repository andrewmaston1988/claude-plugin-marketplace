use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::error::Error;
use crate::flags::get_flag;
use crate::{template, ui};

const BOOK: &str = include_str!("../../../skills/swarm/templates.md");

/// `swarm template` prints the instruction book; `--author <file>` checks a page and saves it.
pub fn run(argv: &[OsString], state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv.iter().skip(1).map(|s| s.to_string_lossy().into_owned()).collect();
    if rest.is_empty() {
        std::io::stdout().write_all(BOOK.as_bytes())?;
        return Ok(0);
    }
    let Some(file) = get_flag("author", &rest).filter(|f| !f.is_empty()) else {
        return Err(Error::new("template takes no other arguments — `swarm template` prints the instructions, `swarm template --author review-board.html` saves a page"));
    };
    ui::out(&template::author(state_dir, &PathBuf::from(file))?);
    Ok(0)
}
