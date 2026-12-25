use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::context_fit::validate_context_fit;
use super::dispatch_budget::{check_command_line_lengths, validate_check_executables};
use super::leaf_guard::project_for;
use super::must_read::{validate_must_read, validate_must_read_runners};
use super::normalize::{NormalizeCtx, check_headroom, normalize_tasks, runner_can_edit_task};
use super::relations::{detect_cycle, validate_task_relations, validate_worktree_groups};
use super::role::{role_errors, role_warnings};
use super::task_shape::validate_task_shapes;
use super::top::{check_child_top_keys, check_host_match, manifest_cwd, manifest_host, manifest_template};
use super::{
    ValidationError, apply_args_to_raw_tasks, args_fingerprint, default_results_dir,
    read_manifest_json,
};
use crate::config::{DEFAULT_TIMEOUT_MS, heartbeat_ms};
use crate::digest::build_digest_task;
use crate::git::{real_repo_toplevel, repo_lookup};
use crate::governance::{GovernanceIo, check_governance, check_run_roots};
use crate::leaf_mcp::leaf_mcp_off;
use crate::leaf_plugins::leaf_plugins_off;
use crate::model_identity::check_model_identity;
use crate::paths::resolve_from;
use crate::provider::catalog::select_claude_catalog;
use crate::provider::{ProviderKind, check_denylist, resolve_provider_identity};
use crate::resume_preview::resume_preview;
use crate::tree_records::tree_roots_for;
use crate::usage::UsageSnapshot;

pub struct LoadOptions<'a> {
    pub args: Option<&'a Map<String, Value>>,
    pub from_registry: bool,
    pub ref_name: Option<&'a str>,
    pub cache: &'a [Value],
    pub headroom: Option<&'a UsageSnapshot>,
    pub preview_resume: bool,
    pub home: &'a Path,
    pub env: &'a HashMap<String, String>,
    pub platform: &'a str,
}

pub struct LoadedPlan {
    pub plan: Value,
    pub manifest_files: Vec<PathBuf>,
    pub stdout_lines: Vec<String>,
}

fn task_label(t: &Value) -> String {
    match t.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(id) => format!("task '{id}'"),
        None => "task with missing id".to_string(),
    }
}

fn transcript_runner_for(t: &Value, cfg: &Value) -> String {
    t.get("provider")
        .and_then(Value::as_str)
        .and_then(ProviderKind::parse)
        .map(|k| k.transcript_runner(cfg))
        .unwrap_or_else(|| "unknown".to_string())
}

/// Port of `loadManifest` (`src/manifest.mjs:228-462`).
pub fn load_manifest(
    path: &str,
    cfg: &Value,
    dispatch_cwd: &Path,
    opts: &LoadOptions<'_>,
) -> Result<LoadedPlan, ValidationError> {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();
    let mut stdout_lines: Vec<String> = Vec::new();
    let catalog_fetched_at = select_claude_catalog(opts.env).map(|c| c.fetched_at);
    let mut probed_guards: HashSet<String> = HashSet::new();

    let manifest_path = resolve_from(dispatch_cwd, path);
    let mut raw = read_manifest_json(&manifest_path).map_err(|e| ValidationError {
        errors: vec![format!("cannot read manifest {}: {e}", manifest_path.display())],
    })?;
    if !raw
        .get("tasks")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
    {
        return Err(ValidationError {
            errors: vec!["manifest must contain a non-empty 'tasks' array".to_string()],
        });
    }

    let cwd = manifest_cwd(&raw, dispatch_cwd, &mut errors);
    let host = manifest_host(&raw, &mut errors);
    check_host_match(host.as_deref(), &mut errors, opts.platform, opts.env);
    let template = manifest_template(&raw, &mut errors);

    let mut used_args: HashSet<String> = HashSet::new();
    if let Some(tasks_arr) = raw.get_mut("tasks").and_then(Value::as_array_mut) {
        apply_args_to_raw_tasks(tasks_arr, opts.args, &mut used_args, &mut errors, &task_label);
    }
    if let Some(digest_obj) = raw.get_mut("digest").and_then(Value::as_object_mut) {
        for key in ["instructions", "report"] {
            if let Some(s) = digest_obj.get(key).and_then(Value::as_str).map(str::to_string) {
                let mut carrier = vec![json!({ "prompt": s })];
                apply_args_to_raw_tasks(
                    &mut carrier,
                    opts.args,
                    &mut used_args,
                    &mut errors,
                    &|_| "digest".to_string(),
                );
                digest_obj.insert(key.to_string(), carrier[0]["prompt"].clone());
            }
        }
    }
    if let Some(g) = raw.get("goal").and_then(Value::as_str).filter(|s| s.contains("{{")).map(str::to_string) {
        let mut carrier = vec![json!({ "prompt": g })];
        apply_args_to_raw_tasks(
            &mut carrier,
            opts.args,
            &mut used_args,
            &mut errors,
            &|_| "goal".to_string(),
        );
        raw["goal"] = carrier[0]["prompt"].clone();
    }

    let logical_override = opts
        .env
        .get("SWARM_LOGICAL_REPO")
        .filter(|s| !s.trim().is_empty())
        .filter(|_| {
            opts.env
                .get("SWARM_SNAPSHOT_DIR")
                .is_some_and(|snap| crate::roots::is_under_root(&cwd.to_string_lossy(), snap))
        })
        .cloned();
    let Some(toplevel) = logical_override.or_else(|| real_repo_toplevel(&cwd)) else {
        return Err(ValidationError {
            errors: vec![format!(
                "swarm: '{}' is not inside a git repository, so this run has no project to be filed under. Run from the repo the work belongs to and pass the manifest by absolute path: cd <repo>; swarm run \"<abs manifest path>\"",
                cwd.display()
            )],
        });
    };

    let hb_ms = heartbeat_ms(cfg);
    let results_dir = match raw.get("resultsDir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        Some(rd) => resolve_from(&cwd, rd),
        None => {
            let fp = args_fingerprint(opts.args);
            default_results_dir(&manifest_path, &toplevel, fp.as_deref(), opts.home, hb_ms)
                .map_err(|e| ValidationError { errors: vec![e] })?
        }
    };

    let ceiling = cfg.get("concurrency").and_then(Value::as_i64).unwrap_or(8);
    let concurrency = raw.get("concurrency").and_then(Value::as_i64).unwrap_or(ceiling);
    if raw.get("concurrency").is_some_and(|v| v.as_i64().is_none()) || concurrency < 1 {
        errors.push(format!(
            "concurrency must be a positive integer (got {})",
            raw.get("concurrency").map(crate::json::to_string_js).unwrap_or_default()
        ));
    } else if concurrency > ceiling {
        errors.push(format!(
            "concurrency {concurrency} exceeds the ceiling {ceiling} set by ~/.swarm/config.json — lower the manifest's concurrency, or raise the ceiling there"
        ));
    }

    let raw_tasks = raw["tasks"].as_array().unwrap().clone();
    validate_task_shapes(&raw_tasks, &mut errors, &task_label);
    validate_task_relations(&raw_tasks, &mut errors, &task_label, false, Some(&runner_can_edit_task));
    validate_must_read(&raw_tasks, &mut errors, &task_label);
    validate_worktree_groups(&raw_tasks, &mut errors, &task_label, Some(&runner_can_edit_task));
    errors.extend(role_errors(&raw_tasks, &task_label, Some(&runner_can_edit_task)));
    warnings.extend(role_warnings(&raw_tasks, &task_label, Some(&runner_can_edit_task)));
    if let Some(cyc) = detect_cycle(&raw_tasks) {
        errors.push(format!("dependency cycle detected: {}", cyc.join(" -> ")));
    }

    let mut seated: BTreeSet<String> = BTreeSet::new();
    for t in &raw_tasks {
        for k in ["provider", "fallbackProvider"] {
            if let Some(p) = t.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                seated.insert(p.to_string());
            }
        }
    }
    let gate_ids: Vec<String> = if !seated.is_empty() {
        seated.into_iter().collect()
    } else {
        cfg.get("providers")
            .and_then(Value::as_object)
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default()
    };
    if check_run_roots(&gate_ids, cfg, &toplevel, &mut errors).is_err() {
        return Err(ValidationError { errors });
    }

    let mut child_plans: HashMap<String, Value> = HashMap::new();
    let mut manifest_files: Vec<PathBuf> = vec![manifest_path.clone()];
    for t in &raw_tasks {
        let Some(child_rel) = t.get("manifest").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let node_id = t.get("id").and_then(Value::as_str).unwrap_or("");
        let node_label = format!("task '{node_id}'");
        let base_dir = if opts.from_registry {
            manifest_path.parent().unwrap_or(&cwd)
        } else {
            &cwd
        };
        let child_path = resolve_from(base_dir, child_rel);
        let mut child_raw = match read_manifest_json(&child_path) {
            Ok(v) => v,
            Err(e) => {
                errors.push(format!("{node_label}: cannot read child manifest {}: {e}", child_path.display()));
                continue;
            }
        };
        if !child_raw.get("tasks").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) {
            errors.push(format!("{node_label}: child manifest '{child_rel}' must contain a non-empty 'tasks' array"));
            continue;
        }
        check_child_top_keys(&child_raw, &format!("{node_label}: child manifest '{child_rel}' "), &mut errors);
        let child_label = |ct: &Value| {
            format!(
                "{node_label} -> child '{}'",
                ct.get("id").and_then(Value::as_str).unwrap_or("with missing id")
            )
        };
        if let Some(arr) = child_raw.get_mut("tasks").and_then(Value::as_array_mut) {
            for ct in arr.iter() {
                if ct.get("manifest").is_some() {
                    let cid = ct.get("id").and_then(Value::as_str).unwrap_or("");
                    let pbase = manifest_path.file_name().and_then(|s| s.to_str()).unwrap_or("");
                    errors.push(format!(
                        "{node_label}: one nesting level — '{pbase}' -> '{child_rel}' may not contain another manifest task ('{cid}')"
                    ));
                }
            }
            apply_args_to_raw_tasks(arr, opts.args, &mut used_args, &mut errors, &child_label);
        }
        let child_tasks_raw = child_raw["tasks"].as_array().unwrap().clone();
        validate_task_shapes(&child_tasks_raw, &mut errors, &child_label);
        validate_task_relations(&child_tasks_raw, &mut errors, &child_label, t.get("forEach").is_some(), Some(&runner_can_edit_task));
        validate_must_read(&child_tasks_raw, &mut errors, &child_label);
        validate_worktree_groups(&child_tasks_raw, &mut errors, &child_label, Some(&runner_can_edit_task));
        errors.extend(role_errors(&child_tasks_raw, &child_label, Some(&runner_can_edit_task)));
        warnings.extend(role_warnings(&child_tasks_raw, &child_label, Some(&runner_can_edit_task)));
        if let Some(cyc) = detect_cycle(&child_tasks_raw) {
            errors.push(format!("{node_label}: dependency cycle in child manifest: {}", cyc.join(" -> ")));
        }
        let empty_children = HashMap::new();
        let child_timeout = t.get("timeoutMs").and_then(Value::as_u64)
            .or_else(|| child_raw.get("timeoutMs").and_then(Value::as_u64))
            .or_else(|| cfg.get("timeoutMs").and_then(Value::as_u64))
            .unwrap_or(DEFAULT_TIMEOUT_MS);
        let mut nctx = NormalizeCtx {
            cwd: &cwd,
            results_dir: &results_dir,
            home: opts.home,
            cfg,
            env: opts.env,
            default_timeout_ms: child_timeout,
            cache: opts.cache,
            headroom: opts.headroom,
            catalog_fetched_at,
            child_plans: &empty_children,
            probed_guards: &mut probed_guards,
            errors: &mut errors,
            warnings: &mut warnings,
            stdout_lines: &mut stdout_lines,
        };
        let child_norm = normalize_tasks(&child_tasks_raw, &mut nctx, &child_label);
        check_command_line_lengths(&child_norm, cfg, opts.platform, &mut errors, &child_label);
        validate_must_read_runners(&child_norm, &mut errors, &child_label, &|ct| transcript_runner_for(ct, cfg));
        validate_context_fit(&child_norm, opts.cache, &mut errors, &mut warnings, &child_label);
        child_plans.insert(node_id.to_string(), json!({ "tasks": child_norm }));
        manifest_files.push(child_path);
    }

    if let Some(args) = opts.args {
        for k in args.keys() {
            if !used_args.contains(k) {
                errors.push(format!(
                    "--args key '{k}' is never referenced by the manifest — remove it or add {{{{args.{k}}}}} where intended"
                ));
            }
        }
    }

    let default_timeout = raw.get("timeoutMs").and_then(Value::as_u64)
        .or_else(|| cfg.get("timeoutMs").and_then(Value::as_u64))
        .unwrap_or(DEFAULT_TIMEOUT_MS);
    let mut nctx = NormalizeCtx {
        cwd: &cwd,
        results_dir: &results_dir,
        home: opts.home,
        cfg,
        env: opts.env,
        default_timeout_ms: default_timeout,
        cache: opts.cache,
        headroom: opts.headroom,
        catalog_fetched_at,
        child_plans: &child_plans,
        probed_guards: &mut probed_guards,
        errors: &mut errors,
        warnings: &mut warnings,
        stdout_lines: &mut stdout_lines,
    };
    let tasks = normalize_tasks(&raw_tasks, &mut nctx, &task_label);
    check_command_line_lengths(&tasks, cfg, opts.platform, &mut errors, &task_label);
    validate_check_executables(&tasks, opts.platform, &mut errors, &task_label);
    validate_must_read_runners(&tasks, &mut errors, &task_label, &|t| transcript_runner_for(t, cfg));
    validate_context_fit(&tasks, opts.cache, &mut errors, &mut warnings, &task_label);

    let mut digest_out: Option<Value> = None;
    if let Some(raw_digest) = raw.get("digest") {
        let Some(dobj) = raw_digest.as_object().filter(|o| o.get("model").and_then(Value::as_str).is_some_and(|s| !s.is_empty())) else {
            errors.push("digest block must be an object with a 'model'".to_string());
            return Err(ValidationError { errors });
        };
        let dmodel = dobj["model"].as_str().unwrap();
        let dprov_res = resolve_provider_identity(raw_digest, cfg, false);
        let dprovider = match dprov_res {
            Ok(id) => {
                for p in id.provider.validate_task(raw_digest, opts.env, None) {
                    errors.push(format!("digest: {p}"));
                }
                let gov_io = GovernanceIo {
                    home: opts.home.to_path_buf(),
                    tree_roots: tree_roots_for(Some(cfg), opts.home, opts.env.get("SWARM_LEGACY_TREE_ROOTS").map(String::as_str)),
                    repo_lookup: &repo_lookup,
                    retry_delay_ms: 1000,
                };
                let digest_cwd = crate::governance::logical_cwd_for_governance(
                    &cwd.to_string_lossy(),
                    opts.env,
                );
                check_governance(id.provider.id(), dmodel, &digest_cwd, "digest", cfg, &mut errors, &gov_io);
                check_headroom(id.provider.id(), dmodel, "digest", opts.headroom, &mut errors, &mut warnings, None);
                check_model_identity(&id.model, id.provider.id(), opts.cache, catalog_fetched_at, "digest", crate::clock::now_ms(), &mut errors, &mut warnings);
                Some(id.provider)
            }
            Err(e) => {
                errors.push(format!("digest: {e}"));
                None
            }
        };
        check_denylist(dmodel, "digest", cfg, &mut errors);
        let mut dmap = Map::new();
        dmap.insert("model".to_string(), Value::String(dmodel.to_string()));
        if let Some(p) = dprovider {
            dmap.insert("provider".to_string(), Value::String(p.id().to_string()));
        }
        dmap.insert(
            "instructions".to_string(),
            Value::String(dobj.get("instructions").and_then(Value::as_str).unwrap_or("").to_string()),
        );
        if let Some(rep) = dobj.get("report") {
            if rep.as_bool() == Some(true) || rep.as_str().is_some_and(|s| !s.trim().is_empty()) {
                dmap.insert("report".to_string(), rep.clone());
            } else if rep.as_bool() != Some(false) && !rep.is_null() {
                errors.push(format!(
                    "digest.report must be true, false, or a non-empty instruction string (got {})",
                    crate::json::to_string_js(rep)
                ));
            }
        }
        if let Some(sr) = dobj.get("seatReason").and_then(Value::as_str) {
            dmap.insert("seatReason".to_string(), Value::String(sr.to_string()));
        }
        digest_out = Some(Value::Object(dmap));
    }

    let pm = project_for(&cwd, cfg, &real_repo_toplevel);
    let plan_off = leaf_mcp_off(pm.project, cfg, "");
    let plan_plugins_off = leaf_plugins_off(pm.project, cfg);

    if opts.preview_resume {
        warnings.extend(resume_preview(&results_dir, &tasks, hb_ms));
    }

    if !errors.is_empty() {
        return Err(ValidationError { errors });
    }

    let mut plan = json!({
        "path": manifest_path.to_string_lossy(),
        "manifestFiles": manifest_files.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>(),
        "cwd": cwd.to_string_lossy(),
        "resultsDir": results_dir.to_string_lossy(),
        "concurrency": concurrency,
        "tasks": tasks,
        "goal": raw.get("goal").and_then(Value::as_str).unwrap_or(""),
        "repoToplevel": toplevel,
        "host": host,
    });
    if let Some(d) = digest_out {
        plan["digest"] = d;
        let dtask = build_digest_task(&plan);
        check_command_line_lengths(&[dtask], cfg, opts.platform, &mut errors, &|_| "digest".to_string());
        if !errors.is_empty() {
            return Err(ValidationError { errors });
        }
    }
    if let Some(t) = template {
        plan["template"] = t;
    }
    if !plan_off.is_empty() {
        plan["mcpOff"] = json!(plan_off);
    }
    if !plan_plugins_off.is_empty() {
        plan["pluginsOff"] = json!(plan_plugins_off);
    }
    if let Some(args) = opts.args.filter(|a| !a.is_empty()) {
        plan["args"] = Value::Object(args.clone());
    }
    if let Some(r) = opts.ref_name.filter(|s| !s.is_empty()) {
        plan["ref"] = Value::String(r.to_string());
    }
    if !warnings.is_empty() {
        plan["warnings"] = json!(warnings);
    }

    Ok(LoadedPlan {
        plan,
        manifest_files,
        stdout_lines,
    })
}
