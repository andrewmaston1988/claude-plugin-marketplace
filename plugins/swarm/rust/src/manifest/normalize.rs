use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use super::leaf_guard::{guard_of, probe_guard, project_for};
pub use super::model_gates::{check_headroom, checkout_toplevel, runner_can_edit_task};
use super::model_gates::validate_leaf_seats;
use super::task_policy::{default_tools_for, has_write_tools, mcp_tools, resolve_worktree_name};
use super::top::host_id;
use crate::git::{real_repo_toplevel, repo_lookup};
use crate::governance::GovernanceIo;
use crate::leaf_mcp::{leaf_mcp_off, tool_uses_server};
use crate::leaf_plugins::{
    leaf_plugins_off, overlap_message, plugin_server_overlaps, plugins_report_line,
};
use crate::paths::{resolve_from, run_scope_key};
use crate::provider::ProviderKind;
use crate::tree_records::tree_roots_for;
use crate::usage::UsageSnapshot;

pub struct NormalizeCtx<'a> {
    pub cwd: &'a Path,
    pub results_dir: &'a Path,
    pub home: &'a Path,
    pub cfg: &'a Value,
    pub env: &'a HashMap<String, String>,
    pub default_timeout_ms: u64,
    pub cache: &'a [Value],
    pub headroom: Option<&'a UsageSnapshot>,
    pub catalog_fetched_at: Option<i64>,
    pub child_plans: &'a HashMap<String, Value>,
    pub probed_guards: &'a mut HashSet<String>,
    pub errors: &'a mut Vec<String>,
    pub warnings: &'a mut Vec<String>,
    pub stdout_lines: &'a mut Vec<String>,
}

/// Port of `normalizeTasks` (`src/manifest-normalize.mjs:34-307`).
pub fn normalize_tasks(
    raw_tasks: &[Value],
    ctx: &mut NormalizeCtx<'_>,
    label: &dyn Fn(&Value) -> String,
) -> Vec<Value> {
    let in_distro = host_id(ctx.env).starts_with("wsl:");
    let mut tops: HashMap<PathBuf, Option<String>> = HashMap::new();
    let mut mcp_roster_cache: Option<Vec<String>> = None;
    let mut get_mcp = || -> Vec<String> { mcp_roster_cache.get_or_insert_with(mcp_tools).clone() };

    let off_names: Vec<String> = ctx
        .cfg
        .get("mcp")
        .and_then(|m| m.get("off"))
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let on_names: Vec<String> = ctx
        .cfg
        .get("projects")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .flat_map(|p| {
                    p.get("mcp")
                        .and_then(|m| m.get("on"))
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default()
                })
                .collect()
        })
        .unwrap_or_default();

    if !off_names.is_empty() || !on_names.is_empty() {
        let roster = get_mcp();
        if !roster.is_empty() {
            let known: HashSet<String> = roster
                .iter()
                .map(|t| t.strip_prefix("mcp__").unwrap_or(t).to_string())
                .collect();
            for (list, key) in [(&off_names, "mcp.off"), (&on_names, "projects[].mcp.on")] {
                for name in list {
                    if name.starts_with("plugin:") || known.contains(name) {
                        continue;
                    }
                    let msg = format!(
                        "{key} names '{name}', which is not a user-scope MCP server in ~/.claude.json"
                    );
                    if !ctx.warnings.contains(&msg) {
                        ctx.warnings.push(msg);
                    }
                }
            }
        }
    }

    for overlap in plugin_server_overlaps(ctx.cfg, &[]) {
        let msg = format!("config: {}", overlap_message(&overlap));
        if !ctx.errors.contains(&msg) {
            ctx.errors.push(msg);
        }
    }

    let extra_roots = ctx.env.get("SWARM_LEGACY_TREE_ROOTS").map(String::as_str);
    let gov_io = GovernanceIo {
        home: ctx.home.to_path_buf(),
        tree_roots: tree_roots_for(Some(ctx.cfg), ctx.home, extra_roots),
        repo_lookup: &repo_lookup,
        retry_delay_ms: 1000,
    };

    let mut mcp_lines: HashSet<String> = HashSet::new();
    let mut plugin_lines: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(raw_tasks.len());

    for t in raw_tasks {
        let l = label(t);
        let is_compute = t.get("compute").is_some();
        let is_integrate = t.get("integrate").is_some();
        let is_manifest = t.get("manifest").is_some();
        let is_leaf = !is_compute && !is_integrate && !is_manifest;

        let original_cwd = match t.get("cwd").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            Some(c) => resolve_from(ctx.cwd, c),
            None => ctx.cwd.to_path_buf(),
        };
        let original_cwd_str = original_cwd.to_string_lossy().into_owned();
        let governance_cwd =
            crate::governance::logical_cwd_for_governance(&original_cwd_str, ctx.env);

        let (provider, fallback_provider, resolved_effort) = if is_leaf {
            let res = validate_leaf_seats(
                t,
                &l,
                &governance_cwd,
                ctx.cfg,
                ctx.env,
                ctx.cache,
                ctx.headroom,
                ctx.catalog_fetched_at,
                &gov_io,
                ctx.errors,
                ctx.warnings,
            );
            (res.provider, res.fallback_provider, res.resolved_effort)
        } else {
            (None, None, None)
        };

        let mut guard = None;
        let mut mcp_off = Vec::new();
        let mut plugins_off = Vec::new();
        if is_leaf {
            let pm = project_for(&original_cwd, ctx.cfg, &real_repo_toplevel);
            let resolved_guard = guard_of(pm.project);
            if t.get("leafGuard").and_then(Value::as_bool) == Some(false) {
                if resolved_guard.is_some() {
                    ctx.stdout_lines
                        .push("leaf guard: off (task opt-out)".to_string());
                }
            } else if let Some(g) = resolved_guard {
                probe_guard(&g, &original_cwd, &l, ctx.probed_guards, ctx.errors);
                let suffix = if provider == Some(ProviderKind::Codex) {
                    " (fires once swarm's hooks are trusted in Codex)"
                } else {
                    ""
                };
                ctx.stdout_lines
                    .push(format!("leaf guard: {} → {}{suffix}", g.name, g.command));
                guard = Some(g);
            }
            let allowed_tools = t.get("allowedTools").and_then(Value::as_str).unwrap_or("");
            mcp_off = leaf_mcp_off(pm.project, ctx.cfg, allowed_tools);
            if !off_names.is_empty() {
                let key = format!("{}|{}", pm.repo_name, mcp_off.join(","));
                if mcp_lines.insert(key) {
                    let body = if mcp_off.is_empty() {
                        "none".to_string()
                    } else {
                        mcp_off.join(", ")
                    };
                    ctx.stdout_lines.push(format!("leaf mcp: off {body}"));
                }
            }
            plugins_off = leaf_plugins_off(pm.project, ctx.cfg);
            if let Some(pl) = plugins_report_line(ctx.cfg, pm.project, &pm.repo_name, &plugins_off) {
                if plugin_lines.insert(format!("{}|{pl}", pm.repo_name)) {
                    ctx.stdout_lines.push(pl);
                }
            }
        }

        let mut checkout_top: Option<String> = None;
        let mut branch_scope: Option<String> = None;
        let primary_can_edit = is_leaf
            && provider
                .and_then(ProviderKind::can_edit_files)
                .unwrap_or_else(|| has_write_tools(t.get("allowedTools").and_then(Value::as_str)));
        if primary_can_edit {
            let top = tops
                .entry(original_cwd.clone())
                .or_insert_with(|| checkout_toplevel(&original_cwd))
                .clone();
            match top {
                None => ctx.errors.push(format!(
                    "{l}: task cwd '{original_cwd_str}' is not inside a git repository, so it cannot get a worktree — point cwd into a repo, or drop the write tools and read it in place (e.g. \"allowedTools\": \"Read,Grep,Glob\")"
                )),
                Some(top_str) => {
                    checkout_top = Some(top_str);
                    if t.get("branch").is_none() {
                        branch_scope = Some(run_scope_key(ctx.results_dir));
                    }
                }
            }
        } else if is_leaf
            && provider.is_some()
            && fallback_provider.is_some_and(|fp| fp.can_edit_files() == Some(true))
        {
            ctx.errors.push(format!(
                "{l}: read-only primary ({}) cannot fall back to always-writer provider '{}' — the leaf has no scheduler worktree to isolate fallback edits; seat a writer primary or pick a non-writer fallback",
                provider.unwrap().id(),
                fallback_provider.unwrap().id()
            ));
        }

        if is_integrate && t.get("branch").is_none() {
            branch_scope = Some(run_scope_key(ctx.results_dir));
        }

        let mut probe_task = t.clone();
        if let (Some(obj), Some(p)) = (probe_task.as_object_mut(), provider) {
            obj.insert("provider".to_string(), Value::String(p.id().to_string()));
        }
        let worktree_name = if is_integrate {
            t.get("integrate")
                .and_then(|i| i.get("into"))
                .and_then(Value::as_str)
                .map(str::to_string)
        } else {
            resolve_worktree_name(&probe_task, Some(&runner_can_edit_task))
        };

        let mut norm = Map::new();
        let tid = t.get("id").and_then(Value::as_str).unwrap_or("");
        norm.insert("id".to_string(), Value::String(tid.to_string()));
        norm.insert(
            "prompt".to_string(),
            Value::String(if is_leaf {
                t.get("prompt").and_then(Value::as_str).unwrap_or("").to_string()
            } else {
                String::new()
            }),
        );
        let model_val = if is_manifest {
            "manifest"
        } else if is_compute {
            "compute"
        } else if is_integrate {
            "integrate"
        } else {
            t.get("model").and_then(Value::as_str).unwrap_or("")
        };
        norm.insert("model".to_string(), Value::String(model_val.to_string()));
        if is_leaf {
            if let Some(p) = provider {
                norm.insert("provider".to_string(), Value::String(p.id().to_string()));
            }
            if let Some(fm) = t.get("fallbackModel").and_then(Value::as_str) {
                norm.insert("fallbackModel".to_string(), Value::String(fm.to_string()));
            }
            if let Some(fp) = fallback_provider {
                norm.insert(
                    "fallbackProvider".to_string(),
                    Value::String(fp.id().to_string()),
                );
            }
            if let Some(sr) = t.get("seatReason").and_then(Value::as_str) {
                norm.insert("seatReason".to_string(), Value::String(sr.to_string()));
            }
            if let Some(r) = t.get("role") {
                norm.insert("role".to_string(), r.clone());
            }
            let eff_val = if provider.is_some_and(ProviderKind::effort_in_model_id) {
                t.get("effort").and_then(Value::as_str).map(str::to_string)
            } else {
                resolved_effort
            };
            if let Some(e) = eff_val {
                norm.insert("effort".to_string(), Value::String(e));
            }
            let authored_tools = t
                .get("allowedTools")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let final_tools = match authored_tools {
                Some(s) => s.to_string(),
                None => {
                    let filtered_mcp: Vec<String> = get_mcp()
                        .into_iter()
                        .filter(|tool| !mcp_off.iter().any(|srv| tool_uses_server(tool, srv)))
                        .collect();
                    default_tools_for(provider.map(ProviderKind::id), &filtered_mcp)
                }
            };
            norm.insert("allowedTools".to_string(), Value::String(final_tools));
            if authored_tools.is_some() {
                norm.insert("toolsAuthored".to_string(), json!(true));
            }
        } else {
            norm.insert("allowedTools".to_string(), Value::String(String::new()));
        }

        norm.insert("cwd".to_string(), Value::String(original_cwd_str.clone()));
        norm.insert("originalCwd".to_string(), Value::String(original_cwd_str));
        if let Some(ct) = checkout_top {
            norm.insert("checkoutToplevel".to_string(), Value::String(ct));
        }
        if let Some(bs) = branch_scope {
            norm.insert("branchScope".to_string(), Value::String(bs));
        }
        if let Some(ws) = t.get("workspace") {
            norm.insert("workspace".to_string(), ws.clone());
        }
        if let Some(wn) = worktree_name {
            norm.insert("worktreeName".to_string(), Value::String(wn));
        }
        if is_integrate {
            if let Some(intg) = t.get("integrate") {
                norm.insert("integrate".to_string(), intg.clone());
            }
        }
        if !is_compute && !is_manifest {
            if let Some(br) = t.get("branch") {
                norm.insert("branchName".to_string(), br.clone());
            }
        }
        if let Some(od) = t.get("outputDir").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            norm.insert(
                "outputDir".to_string(),
                Value::String(resolve_from(ctx.cwd, od).to_string_lossy().into_owned()),
            );
        }
        let timeout_ms = t
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(ctx.default_timeout_ms);
        norm.insert("timeoutMs".to_string(), json!(timeout_ms));
        norm.insert(
            "after".to_string(),
            t.get("after").cloned().unwrap_or_else(|| json!([])),
        );
        for k in [
            "compute",
            "when",
            "forEach",
            "returns",
            "mustRead",
            "check",
            "contextWindow",
            "verifyCitations",
            "settings",
        ] {
            if let Some(v) = t.get(k) {
                if is_leaf || matches!(k, "compute" | "when" | "forEach" | "settings") {
                    norm.insert(k.to_string(), v.clone());
                }
            }
        }
        if let Some(cp) = ctx.child_plans.get(tid) {
            norm.insert("childPlan".to_string(), cp.clone());
        }
        if let Some(g) = guard {
            norm.insert(
                "leafGuard".to_string(),
                json!({ "name": g.name, "command": g.command }),
            );
        }
        if !mcp_off.is_empty() {
            norm.insert("mcpOff".to_string(), json!(mcp_off));
        }
        if !plugins_off.is_empty() {
            norm.insert("pluginsOff".to_string(), json!(plugins_off));
        }
        if in_distro {
            let distro_host = host_id(ctx.env);
            let has_win_drive = |text: &str| -> bool {
                let bytes = text.as_bytes();
                for i in 0..bytes.len().saturating_sub(2) {
                    if bytes[i].is_ascii_alphabetic()
                        && bytes[i + 1] == b':'
                        && (bytes[i + 2] == b'\\' || bytes[i + 2] == b'/')
                        && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
                        && bytes.get(i + 3) != Some(&b'/')
                    {
                        return true;
                    }
                }
                false
            };
            let prompt_has_win = norm
                .get("prompt")
                .and_then(Value::as_str)
                .is_some_and(has_win_drive);
            let check_has_win = norm
                .get("check")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .any(crate::wsl::paths::is_windows_path)
                });
            if prompt_has_win || check_has_win {
                ctx.warnings.push(format!(
                    "{l}: references a Windows drive path while running on {distro_host} — use repo-relative or /mnt/<drive>/ paths"
                ));
            }
            if let Some(tools) = norm.get("allowedTools").and_then(Value::as_str) {
                let installed = get_mcp();
                for tok in tools.split(',').map(str::trim).filter(|s| s.starts_with("mcp__")) {
                    if tok.starts_with("mcp__claude_ai_") {
                        continue;
                    }
                    if tok.starts_with("mcp__plugin_") {
                        ctx.warnings.push(format!(
                            "{l}: allowedTools names '{tok}' (a plugin-provided server) on {distro_host} — ensure the plugin is enabled inside WSL"
                        ));
                    } else if !installed
                        .iter()
                        .any(|m| m == tok || tok.starts_with(&format!("{m}__")))
                    {
                        ctx.errors.push(format!(
                            "{l}: allowedTools names '{tok}' which is unavailable on {distro_host} — drop it or set \"host\": \"windows\" on the manifest"
                        ));
                    }
                }
            }
        }
        out.push(Value::Object(norm));
    }

    out
}

#[cfg(test)]
#[path = "normalize_tests.rs"]
mod tests;
