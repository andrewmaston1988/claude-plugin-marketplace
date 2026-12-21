use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use crate::cli::usage_cmd::read_all_provider_usage;
use crate::config::{load as load_config, wsl_settings};
use crate::cost::{cost_settings, ollama_cloud_cost_rows, read_snapshots, seat_cost_rows, usage_history_path};
use crate::fsx;
use crate::markers::now_ms;
use crate::md_to_html::render_markdown_to_html;
use crate::providers::enabled_provider_ids;
use crate::roster::model_roster;
use crate::run_cost::{CostDeps, MeterRow, RateCard, RatePrice};
use crate::scores::aggregate::{aggregate, dedupe, overall};
use crate::scores::prior::PRIOR_WEIGHT;
use crate::scores::{read_rows, scores_path};
use crate::serve::log::DaemonLog;
use crate::wsl::client::service_base_url;
use crate::wsl::distro::read_token;
use crate::wsl::run_mirror::mirror_runs;

fn safe_segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'.' | b'_' | b'[' | b']' | b'~' | b'-')
        })
}

fn load_rate_cards(home: &Path) -> BTreeMap<String, RateCard> {
    let mut cards = BTreeMap::new();
    let Some(raw) = fsx::read_json(&home.join("rate-cards.json")) else {
        return cards;
    };
    let Some(obj) = raw.as_object() else {
        return cards;
    };
    for (prov, entry) in obj {
        let Some(prices_obj) = entry.get("prices").and_then(Value::as_object) else {
            continue;
        };
        let mut prices = BTreeMap::new();
        for (model, p) in prices_obj {
            if let Ok(rp) = serde_json::from_value::<RatePrice>(p.clone()) {
                prices.insert(model.clone(), rp);
            }
        }
        cards.insert(
            prov.clone(),
            RateCard {
                prices,
                suffix_re_source: entry
                    .get("suffixReSource")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            },
        );
    }
    cards
}

/// Pure in-process Rust model host for `swarm serve`.
#[derive(Clone)]
pub struct ModelHost {
    plugin_root: PathBuf,
    state_dir: PathBuf,
    _dlog: DaemonLog,
}

impl ModelHost {
    pub fn start(plugin_root: PathBuf, state_dir: PathBuf, dlog: DaemonLog) -> Self {
        Self {
            plugin_root,
            state_dir,
            _dlog: dlog,
        }
    }

    pub fn close(&self) {}

    fn in_test() -> bool {
        env::var_os("NODE_TEST_CONTEXT").is_some()
    }

    fn clock(&self) -> i64 {
        env::var("SWARM_SERVE_NOW_MS")
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or_else(now_ms)
    }

    fn load_cfg(&self) -> Value {
        if Self::in_test()
            && let Ok(raw) = env::var("SWARM_SERVE_TEST_CFG")
            && let Ok(v) = serde_json::from_str::<Value>(&raw)
        {
            return v;
        }
        let cfg_override = env::var_os("SWARM_CONFIG").map(PathBuf::from);
        load_config(&self.plugin_root, &self.state_dir, cfg_override.as_deref())
            .unwrap_or_else(|_| json!({}))
    }

    fn roster_rows(&self, cfg: &Value) -> Vec<Value> {
        if Self::in_test()
            && let Ok(raw) = env::var("SWARM_SERVE_TEST_ROSTER")
            && let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw)
        {
            return arr;
        }
        let env_map: HashMap<String, String> = env::vars().collect();
        model_roster(&self.state_dir, cfg, &env_map, None).models
    }

    fn score_rows(&self) -> Vec<Value> {
        read_rows(&scores_path(&self.state_dir))
    }

    fn resolve_run(&self, project: &str, name: &str) -> Value {
        if !safe_segment(project) || !safe_segment(name) {
            return json!({ "kind": "missing" });
        }
        let mut found = Vec::new();
        for sub in ["output", "runs"] {
            let candidate = self.state_dir.join(sub).join(project).join(name);
            if candidate.is_dir() {
                found.push(candidate);
            }
        }
        match found.len() {
            0 => json!({ "kind": "missing" }),
            1 => json!({ "kind": "dir", "dir": found[0].to_string_lossy() }),
            _ => {
                let paths: Vec<String> =
                    found.iter().map(|p| p.to_string_lossy().into_owned()).collect();
                json!({
                    "kind": "conflict",
                    "body": {
                        "conflict": paths,
                        "remedy": "run swarm migrate-home to consolidate legacy runs/ and output/",
                    }
                })
            }
        }
    }

    fn authored_prompt(dir: &Path, leaf_id: &str) -> Option<String> {
        let m = fsx::read_json(&dir.join("manifest.json"))?;
        if leaf_id == "__digest" || leaf_id == "digest" {
            return m
                .get("digest")
                .and_then(|d| d.get("instructions"))
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        let tasks = m.get("tasks")?.as_array()?;
        if let Some(p) = tasks
            .iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(leaf_id))
            .and_then(|t| t.get("prompt"))
            .and_then(Value::as_str)
        {
            return Some(p.to_string());
        }
        // forEach clone fallback (D1: `fix[2]` -> `fix`) and clone-session fallback
        // (T6: `chain[1]~walk` -> `chain.childPlan.tasks[walk]`).
        let (base_part, child_part) = match leaf_id.split_once('~') {
            Some((b, c)) => (b, Some(c)),
            None => (leaf_id, None),
        };
        let parent_id = crate::leaf_ids::parse_clone_id(base_part)
            .map(|(p, _)| p)
            .unwrap_or(base_part);
        let parent = tasks
            .iter()
            .find(|t| t.get("id").and_then(Value::as_str) == Some(parent_id))?;
        if let Some(child_id) = child_part {
            return parent
                .get("childPlan")
                .and_then(|cp| cp.get("tasks"))
                .and_then(Value::as_array)?
                .iter()
                .find(|t| t.get("id").and_then(Value::as_str) == Some(child_id))
                .and_then(|t| t.get("prompt"))
                .and_then(Value::as_str)
                .map(str::to_string);
        }
        parent
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::to_string)
    }

    fn doc_payload(dir: &Path, name: &str, kind: &str) -> Option<String> {
        let html_path = dir.join(format!("{kind}.html"));
        if let Ok(s) = fs::read_to_string(&html_path) {
            return Some(s);
        }
        let md_path = dir.join(format!("{kind}.md"));
        let md = fs::read_to_string(&md_path).ok()?;
        Some(render_markdown_to_html(&md, &format!("{name} · {kind}")))
    }

    fn build_cost_deps(&self, cloud_suffix: &str) -> CostDeps {
        let cards = load_rate_cards(&self.state_dir);
        let snaps = read_snapshots(&usage_history_path(&self.state_dir));
        let rows = ollama_cloud_cost_rows(&snaps, cloud_suffix);
        let meter_rows = rows
            .into_iter()
            .filter_map(|r| {
                let model = r.get("model")?.as_str()?.to_string();
                let pts = r.get("ptsPerReq").and_then(Value::as_f64);
                Some(MeterRow { model, pts_per_req: pts })
            })
            .collect();
        CostDeps { cards, meter_rows }
    }

    pub fn cost_deps(&self, cloud_suffix: &str) -> CostDeps {
        self.build_cost_deps(cloud_suffix)
    }

    pub fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let cfg = self.load_cfg();
        match method {
            "cost_deps" => {
                let suffix = params
                    .get("cloudSuffix")
                    .and_then(Value::as_str)
                    .unwrap_or(":cloud");
                let deps = self.build_cost_deps(suffix);
                serde_json::to_value(deps).map_err(|e| e.to_string())
            }
            "resolve_run" => {
                let project = params.get("project").and_then(Value::as_str).unwrap_or("");
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                Ok(self.resolve_run(project, name))
            }
            "leaf" => {
                let dir = PathBuf::from(params.get("dir").and_then(Value::as_str).unwrap_or(""));
                let leaf_id = params.get("leafId").and_then(Value::as_str).unwrap_or("");
                let superseded = params
                    .get("superseded")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if leaf_id.contains('/') || leaf_id.contains('\\') || leaf_id.contains("..") {
                    return Ok(json!({ "found": false }));
                }
                let file = dir.join("results").join(format!("{leaf_id}.json"));
                if !file.exists() || superseded {
                    return Ok(match Self::authored_prompt(&dir, leaf_id) {
                        Some(prompt) => json!({ "found": true, "authored": true, "prompt": prompt }),
                        None => json!({ "found": false }),
                    });
                }
                let Some(mut r) = fsx::read_json(&file) else {
                    return Ok(json!({ "found": false }));
                };
                if let Some(obj) = r.as_object_mut() {
                    obj.remove("log");
                    if !obj.contains_key("output")
                        && let Some(oj) = obj.get("outputJson").cloned()
                    {
                        obj.insert("output".to_string(), oj);
                    }
                    if !obj.contains_key("prompt")
                        && let Some(p) = Self::authored_prompt(&dir, leaf_id)
                    {
                        obj.insert("prompt".to_string(), Value::String(p));
                    }
                }
                Ok(json!({ "found": true, "result": r }))
            }
            "report_payload" => {
                let dir = PathBuf::from(params.get("dir").and_then(Value::as_str).unwrap_or(""));
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                Ok(match Self::doc_payload(&dir, name, "report") {
                    Some(html) => json!({ "found": true, "html": html }),
                    None => json!({ "found": false }),
                })
            }
            "digest_payload" => {
                let dir = PathBuf::from(params.get("dir").and_then(Value::as_str).unwrap_or(""));
                let name = params.get("name").and_then(Value::as_str).unwrap_or("");
                Ok(match Self::doc_payload(&dir, name, "digest") {
                    Some(html) => json!({ "found": true, "html": html }),
                    None => json!({ "found": false }),
                })
            }
            "scores_rows" => {
                let rows = self.score_rows();
                let live = dedupe(&rows, &self.state_dir);
                Ok(json!({
                    "path": scores_path(&self.state_dir).to_string_lossy(),
                    "lines": rows.len(),
                    "live": live,
                    "priorWeight": PRIOR_WEIGHT,
                }))
            }
            "aggregate" => {
                let rows = self.score_rows();
                let aspect = params.get("aspect").and_then(Value::as_str);
                let model = params.get("model").and_then(Value::as_str);
                let domain = params.get("domain").and_then(Value::as_str);
                let now = params
                    .get("now")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(|| self.clock());
                let filtered: Vec<Value> = rows
                    .into_iter()
                    .filter(|r| {
                        domain.is_none_or(|d| r.get("domain").and_then(Value::as_str) == Some(d))
                            && model.is_none_or(|m| r.get("model").and_then(Value::as_str) == Some(m))
                    })
                    .collect();
                Ok(aggregate(&filtered, aspect, true, now, &self.state_dir))
            }
            "overall" => {
                let rows = self.score_rows();
                let domain = params.get("domain").and_then(Value::as_str);
                let model = params.get("model").and_then(Value::as_str);
                let now = params
                    .get("now")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(|| self.clock());
                let filtered: Vec<Value> = rows
                    .into_iter()
                    .filter(|r| {
                        domain.is_none_or(|d| r.get("domain").and_then(Value::as_str) == Some(d))
                            && model.is_none_or(|m| r.get("model").and_then(Value::as_str) == Some(m))
                    })
                    .collect();
                Ok(overall(&filtered, true, now, &self.state_dir))
            }
            "cost_view" => {
                let settings = cost_settings(&cfg);
                let roster = self.roster_rows(&cfg);
                let rows = seat_cost_rows(&cfg, &self.state_dir, &roster);
                let score_rows = self.score_rows();
                let now = params
                    .get("now")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(|| self.clock());
                let frontier_pts = crate::scores::aggregate::frontier(
                    &score_rows,
                    &rows,
                    settings.bands,
                    now,
                    &self.state_dir,
                    None,
                );
                let sections = crate::cost_view::build_cost_sections(
                    &rows,
                    &frontier_pts,
                    settings.value_margin,
                );
                Ok(json!({
                    "rows": rows,
                    "sections": sections,
                    "bands": settings.bands,
                    "valueMargin": settings.value_margin,
                    "cloudSuffix": settings.cloud_suffix,
                }))
            }
            "usage_payload" => {
                if Self::in_test()
                    && let Ok(raw) = env::var("SWARM_SERVE_TEST_USAGE")
                    && let Ok(v) = serde_json::from_str::<Value>(&raw)
                {
                    return Ok(v);
                }
                let cached = params
                    .get("cached")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let provider = params
                    .get("provider")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                let usages = read_all_provider_usage(&cfg, &self.state_dir, provider, !cached);
                let serialized: Vec<Value> = usages
                    .into_iter()
                    .filter_map(|u| serde_json::to_value(u).ok())
                    .collect();
                Ok(json!({ "usages": serialized, "errors": {} }))
            }
            "provider_probe" => {
                let enabled = enabled_provider_ids(&cfg);
                let probes: Vec<Value> = enabled
                    .into_iter()
                    .map(|id| json!({ "id": id, "ok": true }))
                    .collect();
                Ok(Value::Array(probes))
            }
            "refresh_run_mirror" => {
                if Self::in_test() {
                    return Ok(json!({ "error": null }));
                }
                let Some(settings) = wsl_settings(&cfg) else {
                    return Ok(json!({ "error": null }));
                };
                let Ok(Some(token)) = read_token(&self.state_dir, true) else {
                    return Ok(json!({ "error": null }));
                };
                let base = service_base_url(settings.port);
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| e.to_string())?;
                match rt.block_on(mirror_runs(&base, &token)) {
                    Ok(_) => Ok(json!({ "error": Value::Null })),
                    Err(e) => Ok(json!({ "error": e })),
                }
            }
            other => Err(format!("unknown model-host method: {other}")),
        }
    }
}

#[cfg(test)]
#[path = "model_tests.rs"]
mod tests;
