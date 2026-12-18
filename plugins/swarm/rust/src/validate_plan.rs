use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use crate::clock::now_ms;
use crate::codex_write_preview::codex_write_lines;
use crate::config;
use crate::estimate::{estimate_run, format_estimate, integrate_caps, leaf_counts, load_corpus};
use crate::json::to_pretty_js;
use crate::manifest::effective_plan_doc;
use crate::manifest::loader::{LoadOptions, LoadedPlan, load_manifest};
use crate::provider::cursor::cursor_shell_allow_line;
use crate::registry::resolve_ref;
use crate::resume_preview::{changed_finished, changed_finished_refusal};
use crate::roster::model_roster;
use crate::runlog::read_roots;
use crate::seat_check::seat_check;
use crate::seats::SeatRefusal;
use crate::ui;
use crate::usage::read_ollama_cached;
use crate::validate_summary::contract_summary_lines;

fn seat_refusal_text(r: &SeatRefusal) -> String {
    let where_str = if r.digest {
        "the digest block"
    } else {
        "the task"
    };
    format!(
        "task '{}': seats {} (overall {:.2} n={}), dominated by {} — seat {} or a frontier model, or add \"seatReason\": \"<why this seat>\" to {where_str}, e.g. \"seatReason\": \"cross-family verifier: every non-deepseek ollama model is dominated\"",
        r.leaf, r.model, r.wtd, r.n, r.dominated_by, r.dominated_by
    )
}

pub fn parse_args_flag(rest: &[String]) -> Result<Option<Map<String, Value>>, String> {
    let Some(i) = rest.iter().position(|a| a == "--args") else {
        return Ok(None);
    };
    let raw = rest.get(i + 1).map(String::as_str);
    let parsed = raw.and_then(|s| serde_json::from_str::<Value>(s).ok());
    if let Some(Value::Object(map)) = parsed {
        return Ok(Some(map));
    }
    let got = raw
        .map(|s| serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\"")))
        .unwrap_or_else(|| "undefined".to_string());
    Err(format!(
        "--args must be a JSON object — e.g. --args '{{\"base\":\"master\"}}' (got {got})"
    ))
}

pub struct ValidatedPlan {
    pub code: i32,
    pub plan: Value,
    pub manifest_files: Vec<PathBuf>,
    pub args: Option<Map<String, Value>>,
}

/// Port of `validatePlan` (`src/validate-plan.mjs:23-87`).
pub fn validate_plan(
    rest: &[String],
    plugin_root: &Path,
    state_dir: &Path,
    cwd: &Path,
    env: &HashMap<String, String>,
    quiet: bool,
) -> Result<ValidatedPlan, String> {
    let cfg_override = env.get("SWARM_CONFIG").filter(|s| !s.is_empty()).map(Path::new);
    let cfg = config::load(plugin_root, state_dir, cfg_override)?;
    let args = parse_args_flag(rest)?;
    let resolved = resolve_ref(&rest[0], cwd, state_dir).map_err(|e| e.message)?;
    let from_registry = resolved.source != "path";
    if from_registry {
        ui::out(&format!(
            "resolved: {} → {} ({})",
            rest[0],
            resolved.path.display(),
            resolved.source
        ));
    }

    let roster = model_roster(state_dir, &cfg, env, None);
    for (prov, msg) in &roster.errors {
        ui::err(&format!("warning: roster ({prov}): {msg}"));
    }

    let headroom = read_ollama_cached(&cfg, state_dir, now_ms());
    let platform = if cfg!(windows) { "win32" } else { "linux" };
    let opts = LoadOptions {
        args: args.as_ref(),
        from_registry,
        ref_name: from_registry.then_some(rest[0].as_str()),
        cache: &roster.models,
        headroom: headroom.as_ref(),
        preview_resume: true,
        home: state_dir,
        env,
        platform,
    };

    let LoadedPlan {
        plan,
        manifest_files,
        stdout_lines,
    } = load_manifest(&resolved.path.to_string_lossy(), &cfg, cwd, &opts).map_err(|e| {
        format!("manifest validation failed:\n  - {}", e.errors.join("\n  - "))
    })?;

    for line in &stdout_lines {
        ui::out(line);
    }

    let seats = seat_check(&plan, &cfg, state_dir, env);
    let results_dir = PathBuf::from(plan["resultsDir"].as_str().unwrap_or("."));
    let tasks = plan["tasks"].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let finished = changed_finished(&results_dir, tasks);
    let failed = !seats.refusals.is_empty() || !finished.is_empty();

    if !failed {
        let digest_suffix = if plan.get("digest").is_some_and(|v| !v.is_null()) {
            " + digest"
        } else {
            ""
        };
        ui::out(&format!("manifest OK: {} task(s){digest_suffix}", tasks.len()));
    }
    if let Some(warns) = plan.get("warnings").and_then(Value::as_array) {
        for w in warns.iter().filter_map(Value::as_str) {
            ui::out(&format!("warning: {w}"));
        }
    }

    if !quiet {
        let fans: Vec<&Value> = tasks
            .iter()
            .filter(|t| t.get("forEach").is_some() && t.get("childPlan").is_none())
            .collect();
        let computes: Vec<&Value> = tasks.iter().filter(|t| t.get("compute").is_some()).collect();
        let composed: Vec<&Value> = tasks
            .iter()
            .filter(|t| t.get("childPlan").is_some())
            .collect();
        if !fans.is_empty() || !computes.is_empty() || !composed.is_empty() {
            let leaves: usize = leaf_counts(tasks, None).values().sum();
            let mut caps: Vec<String> = Vec::new();
            for t in &fans {
                let id = t.get("id").and_then(Value::as_str).unwrap_or("");
                let max = t["forEach"]["maxItems"].as_u64().unwrap_or(0);
                caps.push(format!("{id} ≤ {max}"));
            }
            for t in &composed {
                let id = t.get("id").and_then(Value::as_str).unwrap_or("");
                let n = t["childPlan"]["tasks"]
                    .as_array()
                    .map(|a| a.iter().filter(|c| c.get("compute").is_none()).count())
                    .unwrap_or(0);
                if let Some(max) = t.get("forEach").and_then(|f| f.get("maxItems")).and_then(Value::as_u64) {
                    caps.push(format!("{id} ≤ {max} × {n} child leaves"));
                } else {
                    caps.push(format!("{id} = {n} child leaves"));
                }
            }
            caps.extend(integrate_caps(tasks));
            let label = if !composed.is_empty() {
                "expansion"
            } else {
                "forEach expansion"
            };
            let caps_part = if caps.is_empty() {
                String::new()
            } else {
                format!(" after {label} ({})", caps.join(", "))
            };
            let comp_part = if computes.is_empty() {
                String::new()
            } else {
                format!(" · {} compute step(s), zero tokens", computes.len())
            };
            ui::out(&format!("worst case: up to {leaves} leaves{caps_part}{comp_part}"));
        }

        for line in contract_summary_lines(tasks) {
            ui::out(&line);
        }

        let corpus = load_corpus(&read_roots(state_dir));
        let digest = plan.get("digest").filter(|v| !v.is_null());
        let est = estimate_run(tasks, digest, &corpus);
        ui::out(&format_estimate(est.as_ref()));

        if let Some(h) = plan.get("host").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            ui::out(&format!("host: {h} (manifest)"));
        }
        let has_cursor = tasks.iter().any(|t| {
            t.get("provider").and_then(Value::as_str) == Some("cursor")
                || t.get("childPlan")
                    .and_then(|c| c.get("tasks"))
                    .and_then(Value::as_array)
                    .is_some_and(|a| {
                        a.iter()
                            .any(|c| c.get("provider").and_then(Value::as_str) == Some("cursor"))
                    })
        });
        if has_cursor {
            ui::out(&cursor_shell_allow_line(None));
        }
        for line in codex_write_lines(tasks, &cfg) {
            ui::out(&line);
        }
        for line in &seats.lines {
            ui::out(line);
        }
    }

    if failed {
        ui::err("manifest validation failed:");
        for r in &seats.refusals {
            ui::err(&format!("  - {}", seat_refusal_text(r)));
        }
        if !finished.is_empty() {
            ui::err(&format!("  - {}", changed_finished_refusal(&results_dir, &finished)));
        }
        return Ok(ValidatedPlan {
            code: 1,
            plan,
            manifest_files,
            args,
        });
    }

    if !quiet {
        ui::out(&format!("resultsDir: {}", results_dir.display()));
        if rest.iter().any(|a| a == "--resolved") {
            ui::out("resolved manifest:");
            let pretty = to_pretty_js(&effective_plan_doc(&plan));
            ui::out(pretty.trim_end_matches('\n'));
        }
    }

    Ok(ValidatedPlan {
        code: 0,
        plan,
        manifest_files,
        args,
    })
}
