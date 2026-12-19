use std::ffi::OsString;
use std::path::PathBuf;

use crate::error::Error;
use crate::md_to_html::render_run_pages;
use crate::ui;

/// Native `swarm report <resultsDir>` (`scripts/cmd-report.mjs`).
pub fn run(argv: &[OsString]) -> Result<i32, Error> {
    let Some(dir_arg) = argv.get(1).and_then(|s| s.to_str()).filter(|s| !s.is_empty()) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    let dir = PathBuf::from(dir_arg);
    match render_run_pages(&dir, None) {
        Ok(written) if written.is_empty() => {
            ui::err(&format!(
                "swarm: no digest.md or report.md in {dir_arg} — the run has not finished, or it wrote neither document."
            ));
            Ok(1)
        }
        Ok(written) => {
            for p in written {
                ui::out(&p.to_string_lossy());
            }
            Ok(0)
        }
        Err(msg) => {
            ui::err(&format!("swarm: {msg}"));
            Ok(1)
        }
    }
}
