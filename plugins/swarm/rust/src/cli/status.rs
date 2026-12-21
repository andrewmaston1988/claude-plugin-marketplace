use std::env;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::cli::has_mirror_mark;
use crate::clock;
use crate::config::{heartbeat_ms, load as load_config};
use crate::error::Error;
use crate::flags::get_flag;
use crate::git::real_repo_toplevel;
use crate::prune_nudge::project_runs_holding_worktrees;
use crate::results::kept_worktrees_on_disk;
use crate::results::render::render_read_run;
use crate::runlog::read_run_with_quiet;
use crate::ui;

fn launcher_session() -> Option<String> {
    for key in ["CODEX_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "SWARM_SESSION_ID"] {
        if let Ok(v) = env::var(key)
            && !v.trim().is_empty()
        {
            return Some(v.trim().to_string());
        }
    }
    None
}

fn run_mine(plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let Some(session_id) = launcher_session() else {
        ui::err(
            "swarm: status --mine needs a session — set CODEX_SESSION_ID or CLAUDE_CODE_SESSION_ID, or name one run dir: swarm status <resultsDir>.",
        );
        return Ok(1);
    };
    let cwd = env::current_dir()?;
    let Some(toplevel) = real_repo_toplevel(&cwd) else {
        ui::err(&format!(
            "swarm: status --mine needs a git repo — {} is not inside one.",
            cwd.display()
        ));
        return Ok(1);
    };
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));
    let hb_ms = heartbeat_ms(&cfg);
    let extra_legacy = env::var("SWARM_LEGACY_TREE_ROOTS").ok();
    let runs = project_runs_holding_worktrees(
        state_dir,
        &toplevel,
        &session_id,
        false,
        hb_ms,
        Some(&cfg),
        extra_legacy.as_deref(),
    );
    if runs.mine.is_empty() {
        ui::out("swarm: no finished runs from this session are holding worktrees.");
    } else {
        for r in &runs.mine {
            ui::out(&format!(
                "  {} ({} kept worktree{})",
                r.dir.display(),
                r.kept,
                if r.kept == 1 { "" } else { "s" }
            ));
            ui::out(&format!("    swarm prune \"{}\"", r.dir.display()));
        }
    }
    if runs.others > 0 {
        ui::out(&format!(
            "  ({} kept worktree{} from other sessions)",
            runs.others,
            if runs.others == 1 { "" } else { "s" }
        ));
    }
    Ok(0)
}

pub fn render_status_text(dir: &Path, quiet_warn_ms: i64, hb_ms: i64) -> String {
    let at = clock::now_ms();
    match read_run_with_quiet(dir, at, quiet_warn_ms, hb_ms) {
        Some(run) => {
            let mut out = render_read_run(&run, dir, at, quiet_warn_ms);
            if run.finished_ms.is_some() || run.stopped_ms.is_some() {
                let kept = kept_worktrees_on_disk(dir, hb_ms);
                if !kept.is_empty() {
                    out.push_str(&format!(
                        "\n\nkept worktrees ({}):\n",
                        kept.len()
                    ));
                    for wt in &kept {
                        out.push_str(&format!("  {}\n", wt.path));
                    }
                    out.push_str(&format!("  prune: swarm prune \"{}\"", dir.display()));
                }
            }
            out
        }
        None if has_mirror_mark(dir) => {
            format!("swarm · {} · starting (WSL mirror)", dir.display())
        }
        None => {
            let lock_path = dir.join("engine.lock");
            if let Some(rec) = crate::results::lock::read_lock_file(&lock_path) {
                let self_host = crate::wsl::paths::host_id();
                if crate::results::lock::is_foreign_host(rec.host.as_deref(), &self_host) {
                    return format!(
                        "swarm · {} · starting on {}",
                        dir.display(),
                        rec.host.as_deref().unwrap_or("remote host")
                    );
                }
                if rec.pid.is_some_and(crate::process::is_alive) {
                    return format!(
                        "swarm · {} · starting — check again in a few seconds",
                        dir.display()
                    );
                }
                return format!(
                    "stale engine.lock at {} (engine gone before writing run.log)",
                    lock_path.display()
                );
            }
            format!(
                "no run.log at {} (absolute) — either the run has not started or this is not the run's resultsDir; pass the absolute path printed at dispatch.",
                dir.join("run.log").display()
            )
        }
    }
}

/// Native `swarm status <resultsDir> [--watch [--interval <secs>]]` and `swarm status --mine`
/// (`scripts/cmd-status.mjs`). Strictly read-only — never claims or modifies `engine.lock`.
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    if rest.iter().any(|a| a == "--mine") {
        return run_mine(plugin_root, state_dir);
    }
    let Some(raw_dir) = rest.first().filter(|s| !s.starts_with('-')) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    let dir = crate::paths::clean_absolute(Path::new(raw_dir));
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));
    let hb_ms = heartbeat_ms(&cfg);
    let quiet_warn_ms = cfg
        .get("quietWarnSecs")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(60)
        * 1_000;

    if rest.iter().any(|a| a == "--watch") {
        let secs = get_flag("interval", &rest)
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(5)
            .max(1);
        let max_ticks: Option<usize> = env::var("SWARM_WATCH_TICKS")
            .ok()
            .and_then(|s| s.parse().ok())
            .filter(|&n| n > 0);
        let mut tick = 0usize;
        loop {
            if let Some(limit) = max_ticks
                && tick >= limit
            {
                break;
            }
            let _ = std::io::stdout().write_all(b"\x1b[2J\x1b[H");
            let _ = std::io::stdout().flush();
            ui::out(&render_status_text(&dir, quiet_warn_ms, hb_ms));
            ui::out(&format!("(watch: refreshing every {secs}s — Ctrl-C to exit)"));
            tick += 1;
            if max_ticks.is_some_and(|limit| tick >= limit) {
                break;
            }
            thread::sleep(Duration::from_secs(secs));
        }
        return Ok(0);
    }

    ui::out(&render_status_text(&dir, quiet_warn_ms, hb_ms));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::results::lock::{claim_engine, release_engine};
    use crate::temp_dir::swarm_temp_dir;
    use std::fs;

    #[test]
    fn status_cli_reports_starting_for_live_engine_lock_without_run_log() {
        let tmp = swarm_temp_dir("status-lock-").unwrap();
        let run_dir = tmp.join("run-starting");
        fs::create_dir_all(&run_dir).unwrap();
        let claim = claim_engine(&run_dir, 15_000, "run").unwrap();

        let text = render_status_text(&run_dir, 60_000, 15_000);
        release_engine(&claim);

        assert!(
            text.contains("starting") && text.contains("check again in a few seconds"),
            "got:\n{text}"
        );

        fs::write(run_dir.join("engine.lock"), "999999999\n1000\n").unwrap();
        let dead_text = render_status_text(&run_dir, 60_000, 15_000);
        assert!(!dead_text.contains("check again"), "got:\n{dead_text}");

        let _ = fs::remove_dir_all(&tmp);
    }
}
