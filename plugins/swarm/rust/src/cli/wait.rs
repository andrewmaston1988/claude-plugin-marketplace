use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use crate::clock;
use crate::config::{heartbeat_ms, load as load_config};
use crate::error::Error;
use crate::flags::get_flag;
use crate::results::render::render_read_run;
use crate::runlog::{ReadRun, read_run_with_quiet};
use crate::ui;

pub const EXIT_CLEAN: i32 = 0;
pub const EXIT_FAILED: i32 = 1;
pub const EXIT_DEAD: i32 = 2;
pub const EXIT_TIMEOUT: i32 = 3;

const ALIVE_GRACE_MS: i64 = 30_000;

use crate::cli::has_mirror_mark;

pub fn settled_code(run: &ReadRun) -> i32 {
    let any_unsettled = run
        .tasks
        .iter()
        .filter(|t| t.kind != "agentless" || t.last_event_ms.is_some())
        .any(|t| t.state != "ok" && t.state != "skipped");
    if any_unsettled {
        EXIT_FAILED
    } else {
        EXIT_CLEAN
    }
}

/// Native `swarm wait <resultsDir> [--timeout <secs>] [--interval <secs>]` (`src/wait.mjs`).
pub fn run(argv: &[OsString], plugin_root: &Path, state_dir: &Path) -> Result<i32, Error> {
    let rest: Vec<String> = argv
        .iter()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
    let Some(raw_dir) = rest.first().filter(|s| !s.starts_with('-')) else {
        crate::cli::usage::print_usage();
        return Ok(1);
    };
    let abs = if Path::new(raw_dir).is_absolute() {
        PathBuf::from(raw_dir)
    } else {
        env::current_dir()?.join(raw_dir)
    };
    let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
    let cfg = load_config(plugin_root, state_dir, cfg_override.as_deref())
        .unwrap_or_else(|_| serde_json::json!({}));
    let hb_ms = heartbeat_ms(&cfg);
    let quiet_warn_ms = cfg
        .get("quietWarnSecs")
        .and_then(serde_json::Value::as_i64)
        .unwrap_or(60)
        * 1_000;
    let interval_secs = match get_flag("interval", &rest) {
        Some(raw) => match raw.parse::<f64>() {
            Ok(v) if v.is_finite() && v > 0.0 => v,
            _ => {
                ui::err(&format!("swarm: invalid --interval: {raw}"));
                return Ok(EXIT_FAILED);
            }
        },
        None => 5.0,
    };
    let timeout_ms = match get_flag("timeout", &rest) {
        Some(raw) => match raw.parse::<f64>() {
            Ok(v) if v.is_finite() && v > 0.0 => Some((v * 1_000.0) as i64),
            _ => {
                ui::err(&format!("swarm: invalid --timeout: {raw}"));
                return Ok(EXIT_FAILED);
            }
        },
        None => None,
    };

    let start_ms = clock::now_ms();
    loop {
        let at = clock::now_ms();
        let run = read_run_with_quiet(&abs, at, quiet_warn_ms, hb_ms);
        if run.is_none() && !has_mirror_mark(&abs) {
            ui::err(&format!(
                "swarm: no run.log at {} — pass the absolute resultsDir printed at dispatch.",
                abs.join("run.log").display()
            ));
            return Ok(EXIT_FAILED);
        }
        if let Some(ref r) = run {
            let dead = r.aborted_ms.is_some_and(|ab| at - ab >= ALIVE_GRACE_MS);
            if dead || r.finished_ms.is_some() || r.stopped_ms.is_some() {
                ui::out(&render_read_run(r, &abs, at, quiet_warn_ms));
                return Ok(if dead { EXIT_DEAD } else { settled_code(r) });
            }
        }
        if let Some(limit) = timeout_ms
            && at - start_ms >= limit
        {
            let secs = ((at - start_ms) as f64 / 1_000.0).round() as i64;
            ui::err(&format!(
                "swarm: still running after {secs}s — the run is untouched; wait again or check status."
            ));
            return Ok(EXIT_TIMEOUT);
        }
        let mut sleep_ms = (interval_secs * 1_000.0) as u64;
        if let Some(limit) = timeout_ms {
            let remaining = (limit - (at - start_ms)).max(1) as u64;
            sleep_ms = sleep_ms.min(remaining);
        }
        thread::sleep(Duration::from_millis(sleep_ms.max(1)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runlog::read_run_with_quiet;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    fn load_run(lines: &[serde_json::Value]) -> ReadRun {
        let tmp = swarm_temp_dir("wait-code-").unwrap();
        let raw = lines.iter().map(|v| v.to_string()).collect::<Vec<_>>().join("\n") + "\n";
        fs::write(tmp.join("run.log"), raw).unwrap();
        let r = read_run_with_quiet(&tmp, 1_797_800_000_000, 60_000, 15_000).unwrap();
        let _ = fs::remove_dir_all(&tmp);
        r
    }

    #[test]
    fn settled_code_returns_zero_for_ok_and_skipped() {
        let run = load_run(&[
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","tasks":[{"id":"a"},{"id":"b"}]}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"a","state":"ok"}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"b","state":"skipped"}),
            json!({"ts":"2026-12-20T00:00:03.000Z","event":"run-end","ok":true}),
        ]);
        assert_eq!(settled_code(&run), 0);
    }

    #[test]
    fn settled_code_returns_one_for_failed_and_timeout() {
        let run = load_run(&[
            json!({"ts":"2026-12-20T00:00:01.000Z","event":"run-start","tasks":[{"id":"a"}]}),
            json!({"ts":"2026-12-20T00:00:02.000Z","id":"a","state":"failed:timeout"}),
            json!({"ts":"2026-12-20T00:00:03.000Z","event":"run-end","ok":false}),
        ]);
        assert_eq!(settled_code(&run), 1);
    }
}
