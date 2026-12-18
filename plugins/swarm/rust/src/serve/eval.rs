use std::collections::HashSet;
use std::io::{self, Read};
use std::path::Path;

use serde_json::{Value, json};

use crate::net;
use crate::run_cost::CostDeps;
use crate::serve::assets;
use crate::serve::daemon::{self, BindFailureAction, PidRecord};
use crate::serve::estate::{self, filter_runs};
use crate::serve::grouping::project_grouping;
use crate::serve::log::DaemonLog;
use crate::serve::perf_views;
use crate::serve::routes::safe_segment;
use crate::serve::tls;

pub fn run(op: &str) -> i32 {
    let mut input = String::new();
    if let Err(e) = io::stdin().read_to_string(&mut input) {
        eprintln!("serve-eval stdin error: {e}");
        return 1;
    }
    let payload: Value = if input.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&input) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("serve-eval bad json: {e}");
                return 1;
            }
        }
    };
    match dispatch(op, &payload) {
        Ok(val) => {
            println!("{}", serde_json::to_string(&val).unwrap_or_else(|_| "null".into()));
            0
        }
        Err(msg) => {
            eprintln!("{msg}");
            1
        }
    }
}

fn str_vec(v: &Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default()
}

fn dispatch(op: &str, p: &Value) -> Result<Value, String> {
    match op {
        "pageHtml" => {
            if let Some(tpl) = p.get("template").and_then(Value::as_str) {
                let mut map = std::collections::HashMap::new();
                if let Some(obj) = p.get("assets").and_then(Value::as_object) {
                    for (k, v) in obj {
                        if let Some(s) = v.as_str() {
                            map.insert(k.clone(), s.to_string());
                        }
                    }
                }
                assets::inline_page_html(tpl, &map).map(Value::String)
            } else {
                assets::page_html().map(Value::String)
            }
        }
        "logosScript" => Ok(Value::String(assets::logos_script().to_string())),
        "iconSizes" => Ok(json!({
            "ICON_SIZES": assets::ICON_SIZES,
            "MASKABLE_SIZES": assets::MASKABLE_SIZES,
        })),
        "manifestFor" => {
            let tok = p.get("token").and_then(Value::as_str);
            Ok(assets::manifest_for(tok))
        }
        "stampBrandUrls" => {
            let html = p.get("html").and_then(Value::as_str).unwrap_or("");
            let tok = p.get("token").and_then(Value::as_str);
            Ok(Value::String(assets::stamp_brand_urls(html, tok)))
        }
        "safeSegment" => {
            let s = p.get("s").and_then(Value::as_str).unwrap_or("");
            Ok(Value::Bool(safe_segment(s)))
        }
        "projectGrouping" => {
            let keys = str_vec(p, "keys");
            let g = project_grouping(&keys);
            let query_keys = p
                .get("query")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>())
                .unwrap_or_else(|| keys.clone());
            let mut groups = serde_json::Map::new();
            let mut labels = serde_json::Map::new();
            for k in &query_keys {
                let grp = g.group_of(k);
                let lbl = g.label_of(&grp);
                groups.insert(k.clone(), json!(grp));
                labels.insert(grp, json!(lbl));
            }
            for grp in str_vec(p, "labelQuery") {
                labels.insert(grp.clone(), json!(g.label_of(&grp)));
            }
            Ok(json!({ "groups": groups, "labels": labels }))
        }
        "rankCells" => {
            let cells = p.get("cells").and_then(Value::as_array).cloned().unwrap_or_default();
            let suffix = p.get("cloudSuffix").and_then(Value::as_str).unwrap_or(":cloud");
            let view = p.get("view").filter(|v| !v.is_null());
            Ok(Value::Array(perf_views::rank_cells(&cells, suffix, view)))
        }
        "coverage" => Ok(perf_views::coverage(p.get("report").unwrap_or(&Value::Null))),
        "reliability" => {
            let rows = p.get("liveRows").and_then(Value::as_array).cloned().unwrap_or_default();
            Ok(Value::Array(perf_views::reliability(&rows)))
        }
        "leaders" => {
            let report = p.get("report").unwrap_or(&Value::Null);
            let k = p.get("k").and_then(Value::as_u64).unwrap_or(3) as usize;
            let overall = p.get("overallCells").and_then(Value::as_array).map(Vec::as_slice);
            let suffix = p.get("cloudSuffix").and_then(Value::as_str).unwrap_or(":cloud");
            Ok(Value::Array(perf_views::leaders(report, k, overall, suffix)))
        }
        "filterRuns" => {
            let rows = p.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
            let cap = p.get("finishedPerProject").and_then(Value::as_u64).unwrap_or(10) as usize;
            let expanded: HashSet<String> = str_vec(p, "expanded").into_iter().collect();
            let (picked, totals) = filter_runs(&rows, cap, &expanded);
            Ok(json!({ "rows": picked, "finishedTotals": totals }))
        }
        "buildSnapshot" => {
            let home = p.get("home").and_then(Value::as_str).ok_or("missing home")?;
            let now = p.get("now").and_then(Value::as_i64).unwrap_or_else(crate::markers::now_ms);
            let hb = p.get("heartbeatMs").and_then(Value::as_i64).unwrap_or(15_000);
            let qw = p.get("quietWarnMs").and_then(Value::as_i64).unwrap_or(60_000);
            let deps: CostDeps = p
                .get("costDeps")
                .cloned()
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            let cached = p.get("cached").and_then(Value::as_object);
            let injected_list = p.get("injectedList").and_then(Value::as_array);
            let injected_runs = p.get("injectedRuns").and_then(Value::as_object);
            let (rows, version, next_cache, read_dirs) = estate::build_snapshot_with_cache(
                Path::new(home),
                cached,
                injected_list.map(Vec::as_slice),
                injected_runs,
                now,
                hb,
                qw,
                &deps,
            );
            Ok(json!({
                "rows": rows,
                "version": version,
                "cached": next_cache,
                "readDirs": read_dirs,
            }))
        }
        "ensureTls" => {
            let home = p.get("home").and_then(Value::as_str).ok_or("missing home")?;
            let names = str_vec(p, "names");
            let now = p.get("now").and_then(Value::as_i64).unwrap_or_else(crate::markers::now_ms);
            let fail_rename = p.get("failRename").and_then(Value::as_bool).unwrap_or(false);
            let allow_all = p.get("allowAllPermits").and_then(Value::as_bool).unwrap_or(false);
            let res = if allow_all {
                tls::ensure_tls(Path::new(home), &names, now, &|_| true, fail_rename)?
            } else {
                tls::ensure_tls(Path::new(home), &names, now, &tls::permitted, fail_rename)?
            };
            Ok(res.to_json())
        }
        "leafCovers" => {
            let cert = p.get("cert").and_then(Value::as_str).unwrap_or("");
            let names = str_vec(p, "names");
            let allow_all = p.get("allowAllPermits").and_then(Value::as_bool).unwrap_or(false);
            let ok = if allow_all {
                tls::leaf_covers(cert, &names, &|_| true)
            } else {
                tls::leaf_covers(cert, &names, &tls::permitted)
            };
            Ok(Value::Bool(ok))
        }
        "certStatus" => {
            let home = p.get("home").and_then(Value::as_str).ok_or("missing home")?;
            let names = str_vec(p, "names");
            let now = p.get("now").and_then(Value::as_i64).unwrap_or_else(crate::markers::now_ms);
            Ok(tls::cert_status(Path::new(home), &names, now))
        }
        "daemon" => dispatch_daemon(p),
        _ => Err(format!("unknown serve-eval op: {op}")),
    }
}

fn opt_pid_record(p: &Value, key: &str) -> Option<PidRecord> {
    p.get(key)
        .filter(|v| !v.is_null())
        .cloned()
        .and_then(|v| serde_json::from_value(v).ok())
}

fn dispatch_daemon(p: &Value) -> Result<Value, String> {
    let fn_name = p.get("fn").and_then(Value::as_str).unwrap_or("");
    match fn_name {
        "pidPath" => {
            let home = p.get("home").and_then(Value::as_str).unwrap_or("");
            Ok(json!(daemon::pid_path(Path::new(home)).to_string_lossy()))
        }
        "readPid" => {
            let home = p.get("home").and_then(Value::as_str).unwrap_or("");
            match daemon::read_pid(Path::new(home)) {
                Some(r) => serde_json::to_value(r).map_err(|e| e.to_string()),
                None => Ok(Value::Null),
            }
        }
        "writePid" => {
            let home = p.get("home").and_then(Value::as_str).unwrap_or("");
            let rec: PidRecord = serde_json::from_value(p.get("record").cloned().unwrap_or_default())
                .map_err(|e| e.to_string())?;
            daemon::write_pid(Path::new(home), &rec).map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        "clearPid" => {
            let home = p.get("home").and_then(Value::as_str).unwrap_or("");
            daemon::clear_pid(Path::new(home));
            Ok(json!(true))
        }
        "isAlive" => {
            let pid = p.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
            Ok(Value::Bool(crate::process::is_alive(pid)))
        }
        "isStale" => {
            let rec = opt_pid_record(p, "record");
            let installed = p.get("installedVersion").and_then(Value::as_str);
            Ok(Value::Bool(daemon::is_stale(rec.as_ref(), installed)))
        }
        "blocksStart" => {
            let rec = opt_pid_record(p, "record");
            let installed = p.get("installedVersion").and_then(Value::as_str);
            let own_pid = p.get("ownPid").and_then(Value::as_u64).unwrap_or(0) as u32;
            let alive = p.get("alive").and_then(Value::as_bool).unwrap_or(false);
            Ok(Value::Bool(daemon::blocks_start(rec.as_ref(), installed, own_pid, alive)))
        }
        "bindFailureRecordAction" => {
            let cur = opt_pid_record(p, "current");
            let prev = opt_pid_record(p, "prev");
            let own_pid = p.get("ownPid").and_then(Value::as_u64).unwrap_or(0) as u32;
            let prev_alive = p.get("prevAlive").and_then(Value::as_bool).unwrap_or(false);
            match daemon::bind_failure_record_action(cur.as_ref(), prev.as_ref(), own_pid, |_| prev_alive) {
                BindFailureAction::Leave => Ok(json!({ "action": "leave" })),
                BindFailureAction::Clear => Ok(json!({ "action": "clear" })),
                BindFailureAction::Restore(rec) => Ok(json!({ "action": "restore", "record": rec })),
            }
        }
        "hostTrustHint" => {
            let ca = p.get("caPath").and_then(Value::as_str).unwrap_or("");
            Ok(json!(daemon::host_trust_hint(Path::new(ca))))
        }
        "firewallHint" => {
            let port = p.get("port").and_then(Value::as_u64).unwrap_or(7331) as u16;
            Ok(json!(net::firewall_hint(port)))
        }
        "logWrite" => {
            let dir = p.get("dir").and_then(Value::as_str).ok_or("missing dir")?;
            let max_bytes = p.get("maxBytes").and_then(Value::as_u64).unwrap_or(1_048_576);
            let event = p.get("event").and_then(Value::as_str).unwrap_or("info");
            let fields = p.get("fields").cloned().unwrap_or_else(|| json!({}));
            let file = p.get("file").and_then(Value::as_str).unwrap_or("dashboard.log");
            let dlog = DaemonLog::with_options(Path::new(dir), file, max_bytes);
            dlog.log(event, fields);
            Ok(json!(true))
        }
        _ => Err(format!("unknown daemon op: {fn_name}")),
    }
}
