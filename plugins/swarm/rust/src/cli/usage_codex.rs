use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::cli::usage_live::read_cached_or_none;
use crate::fsx::write_json_atomic;
use crate::markers::{ms_to_iso, now_ms};
use crate::usage::cache::{USAGE_TTL_MS, cached_reading, usage_cache_path};
use crate::usage::normalize::{UsageSnapshot, normalize_codex};

const CODEX_RATE_LIMITS_METHOD: &str = "account/rateLimits/read";
const CODEX_ACCOUNT_USAGE_METHOD: &str = "account/usage/read";

fn codex_config<'a>(cfg: &'a Value) -> Option<&'a Value> {
    cfg.get("providers")
        .and_then(|p| p.get("codex"))
        .or_else(|| cfg.get("codex"))
}

fn codex_executable(cfg: &Value) -> String {
    codex_config(cfg)
        .and_then(|c| c.get("path"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("codex")
        .to_string()
}

fn codex_app_server_args(cfg: &Value) -> Vec<String> {
    if let Some(arr) = codex_config(cfg)
        .and_then(|c| c.get("appServerArgs"))
        .and_then(Value::as_array)
    {
        let args: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        if !args.is_empty() {
            return args;
        }
    }
    vec!["app-server".to_string()]
}

pub fn parse_codex_rate_limit_buckets(payload: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(by_id) = payload
        .get("rateLimitsByLimitId")
        .or_else(|| payload.get("rate_limits_by_limit_id"))
        .and_then(Value::as_object)
    {
        for (id, entry) in by_id {
            let mut obj = entry.as_object().cloned().unwrap_or_default();
            let limit_id = obj
                .get("limitId")
                .or_else(|| obj.get("limit_id"))
                .and_then(Value::as_str)
                .unwrap_or(id)
                .to_string();
            obj.insert("kind".into(), Value::String("rate-limit".into()));
            obj.insert("limitId".into(), Value::String(limit_id));
            out.push(Value::Object(obj));
        }
        return out;
    }
    let list = payload
        .get("rateLimits")
        .or_else(|| payload.get("rate_limits"))
        .and_then(Value::as_array)
        .or_else(|| payload.as_array());
    if let Some(arr) = list {
        for (idx, entry) in arr.iter().enumerate() {
            let mut obj = entry.as_object().cloned().unwrap_or_default();
            let limit_id = obj
                .get("limitId")
                .or_else(|| obj.get("limit_id"))
                .or_else(|| obj.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| idx.to_string());
            obj.insert("kind".into(), Value::String("rate-limit".into()));
            obj.insert("limitId".into(), Value::String(limit_id));
            out.push(Value::Object(obj));
        }
    }
    out
}

pub fn parse_codex_account_usage_bucket(payload: &Value) -> Value {
    let mut obj = payload.as_object().cloned().unwrap_or_default();
    let summary = obj
        .get("summary")
        .or_else(|| obj.get("accountSummary"))
        .or_else(|| obj.get("account_summary"))
        .cloned()
        .unwrap_or(Value::Null);
    let daily = obj
        .get("dailyUsageBuckets")
        .or_else(|| obj.get("daily_usage_buckets"))
        .or_else(|| obj.get("dailyUsage"))
        .or_else(|| obj.get("daily_usage"))
        .cloned()
        .unwrap_or(Value::Null);
    obj.insert("kind".into(), Value::String("account-usage".into()));
    obj.insert("summary".into(), summary);
    obj.insert("dailyUsageBuckets".into(), daily);
    Value::Object(obj)
}

pub fn build_codex_usage_reading(
    rate_limits: Option<&Value>,
    account_usage: Option<&Value>,
    failure_reason: Option<String>,
    now: i64,
) -> Option<Value> {
    if rate_limits.is_none() && account_usage.is_none() {
        return None;
    }
    let mut buckets = rate_limits
        .map(parse_codex_rate_limit_buckets)
        .unwrap_or_default();
    if let Some(usage) = account_usage {
        buckets.push(parse_codex_account_usage_bucket(usage));
    }
    let provenance = if failure_reason.is_some() { "partial" } else { "live" };
    if let Some(ref reason) = failure_reason {
        buckets.push(json!({ "kind": "unavailable", "reason": reason }));
    }
    let prelim = json!({ "buckets": buckets, "provenance": provenance });
    let exhausted = normalize_codex(&prelim).state == "exhausted";
    let mut obj = serde_json::Map::new();
    obj.insert("provider".into(), Value::String("codex".into()));
    obj.insert("buckets".into(), Value::Array(buckets));
    obj.insert("source".into(), Value::String("codex-app-server".into()));
    obj.insert("provenance".into(), Value::String(provenance.into()));
    obj.insert("asOf".into(), Value::String(ms_to_iso(now)));
    obj.insert("fetchedAt".into(), Value::Number(now.into()));
    obj.insert("exhausted".into(), Value::Bool(exhausted));
    if let Some(reason) = failure_reason {
        obj.insert("reason".into(), Value::String(reason));
    }
    Some(Value::Object(obj))
}

fn rpc_error_message(msg: &Value) -> Option<String> {
    let err = msg.get("error")?;
    if err.is_null() {
        return None;
    }
    err.get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| Some(err.to_string()))
}

fn recv_until_id(
    rx: &mpsc::Receiver<Value>,
    target_id: i64,
    deadline: Instant,
) -> Result<Value, String> {
    loop {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Err("codex app-server timed out".to_string());
        }
        match rx.recv_timeout(rem) {
            Ok(msg) if msg.get("id").and_then(Value::as_i64) == Some(target_id) => return Ok(msg),
            Ok(_) => continue,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err("codex app-server timed out".to_string());
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err("codex app-server exited before responding".to_string());
            }
        }
    }
}

fn query_codex_app_server(
    exe: &str,
    args: &[String],
    timeout: Duration,
) -> Result<(Option<Value>, Option<Value>, Option<String>), String> {
    let mut child = Command::new(exe)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("spawn {exe}: {e}"))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "codex app-server stdin unavailable".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "codex app-server stdout unavailable".to_string())?;

    let (tx, rx) = mpsc::channel::<Value>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
                if tx.send(val).is_err() {
                    break;
                }
            }
        }
    });

    let deadline = Instant::now() + timeout;
    let send = |stdin: &mut std::process::ChildStdin, msg: &Value| -> Result<(), String> {
        let line = format!("{}\n", serde_json::to_string(msg).unwrap_or_default());
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("write to codex app-server: {e}"))
    };

    let outcome = (|| -> Result<(Option<Value>, Option<Value>, Option<String>), String> {
        send(
            &mut stdin,
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "clientInfo": { "name": "swarm", "title": "swarm", "version": "0.4.2" },
                    "capabilities": {}
                }
            }),
        )?;
        let init_resp = recv_until_id(&rx, 1, deadline)?;
        if let Some(err) = rpc_error_message(&init_resp) {
            return Err(format!("initialize: {err}"));
        }
        send(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "method": "initialized", "params": {} }),
        )?;
        send(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "id": 2, "method": CODEX_RATE_LIMITS_METHOD, "params": {} }),
        )?;
        send(
            &mut stdin,
            &json!({ "jsonrpc": "2.0", "id": 3, "method": CODEX_ACCOUNT_USAGE_METHOD, "params": {} }),
        )?;

        let mut rate_limits: Option<Value> = None;
        let mut account_usage: Option<Value> = None;
        let mut failure: Option<String> = None;
        let mut got_2 = false;
        let mut got_3 = false;

        while !(got_2 && got_3) {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                break;
            }
            match rx.recv_timeout(rem) {
                Ok(msg) => match msg.get("id").and_then(Value::as_i64) {
                    Some(2) => {
                        got_2 = true;
                        if let Some(err) = rpc_error_message(&msg) {
                            failure = Some(format!("{CODEX_RATE_LIMITS_METHOD}: {err}"));
                        } else if let Some(res) = msg.get("result") {
                            rate_limits = Some(res.clone());
                        }
                    }
                    Some(3) => {
                        got_3 = true;
                        if let Some(err) = rpc_error_message(&msg) {
                            if failure.is_none() {
                                failure = Some(format!("{CODEX_ACCOUNT_USAGE_METHOD}: {err}"));
                            }
                        } else if let Some(res) = msg.get("result") {
                            account_usage = Some(res.clone());
                        }
                    }
                    _ => {}
                },
                Err(_) => break,
            }
        }
        Ok((rate_limits, account_usage, failure))
    })();

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    outcome
}

pub fn fetch_codex_live(cfg: &Value, state_dir: &Path) -> UsageSnapshot {
    let now = now_ms();
    if let Some(cached) = cached_reading("codex", state_dir, USAGE_TTL_MS, now) {
        if cached.get("provenance").and_then(Value::as_str) == Some("cached") {
            return normalize_codex(&cached);
        }
    }
    let exe = codex_executable(cfg);
    let args = codex_app_server_args(cfg);
    let err_msg = match query_codex_app_server(&exe, &args, Duration::from_secs(10)) {
        Ok((rate_limits, account_usage, failure)) => {
            if let Some(reading) = build_codex_usage_reading(
                rate_limits.as_ref(),
                account_usage.as_ref(),
                failure.clone(),
                now,
            ) {
                let _ = write_json_atomic(
                    &usage_cache_path("codex", state_dir),
                    &json!({ "fetchedAt": now, "result": reading }),
                );
                return normalize_codex(&reading);
            }
            failure.unwrap_or_else(|| "codex app-server returned no usage data".to_string())
        }
        Err(e) => e,
    };
    let cache_path = usage_cache_path("codex", state_dir);
    if let Some(mut existing) = crate::fsx::read_json(&cache_path).and_then(|v| v.as_object().cloned()) {
        existing.insert("lastError".into(), Value::String(err_msg));
        existing.insert("lastErrorAt".into(), Value::Number(now.into()));
        let _ = write_json_atomic(&cache_path, &Value::Object(existing));
    }
    read_cached_or_none("codex", cfg, state_dir, now)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rate_limits_and_account_usage_into_canonical_reading() {
        let rl = json!({
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 42, "windowDurationMins": 300, "resetsAt": 1797738701 },
                    "secondary": { "usedPercent": 16, "windowDurationMins": 10080, "resetsAt": 1798325501 }
                }
            }
        });
        let au = json!({ "summary": { "lifetimeTokens": 1234 }, "dailyUsageBuckets": [] });
        let reading = build_codex_usage_reading(Some(&rl), Some(&au), None, 1_797_800_000_000)
            .expect("reading");
        assert_eq!(reading["provider"], "codex");
        assert_eq!(reading["provenance"], "live");
        assert_eq!(reading["exhausted"], false);
        let snap = normalize_codex(&reading);
        assert_eq!(snap.state, "ok");
        assert_eq!(snap.limits.len(), 2);
        assert_eq!(snap.limits[0].percent, 42.0);
        assert_eq!(snap.limits[1].percent, 16.0);
    }

    #[test]
    fn marks_partial_when_one_endpoint_fails_and_exhausted_at_100() {
        let rl = json!({
            "rateLimits": [{
                "limitId": "codex",
                "primary": { "usedPercent": 100, "windowDurationMins": 300, "resetsAt": 1797738701 }
            }]
        });
        let reading = build_codex_usage_reading(
            Some(&rl),
            None,
            Some("account/usage/read: unavailable".to_string()),
            1_797_800_000_000,
        )
        .expect("reading");
        assert_eq!(reading["provenance"], "partial");
        assert_eq!(reading["exhausted"], true);
        assert_eq!(normalize_codex(&reading).state, "exhausted");
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn codex_usage_empty_cache_not_written_on_failure_and_partial_reading() {
        let tmp = swarm_temp_dir("codex-bank-").unwrap();
        let cfg = json!({ "providers": { "codex": { "path": "nonexistent-codex-binary-xyz" } } });
        let snap = fetch_codex_live(&cfg, &tmp);
        assert_eq!(snap.provenance, "none");
        assert!(!tmp.join("codex-usage.json").exists());

        let rl_100 = json!({
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 10, "windowDurationMins": 300 },
                    "secondary": { "usedPercent": 100, "windowDurationMins": 10080 }
                }
            }
        });
        let r100 = build_codex_usage_reading(Some(&rl_100), None, Some("account err".into()), 1000).unwrap();
        assert_eq!(r100["exhausted"], true);
        assert_eq!(r100["provenance"], "partial");

        let rl_99 = json!({
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 99, "windowDurationMins": 300 },
                    "secondary": { "usedPercent": 99, "windowDurationMins": 10080 }
                }
            }
        });
        let r99 = build_codex_usage_reading(Some(&rl_99), None, None, 1000).unwrap();
        assert_eq!(r99["exhausted"], false);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_usage_clean_two_endpoints_is_live_without_unavailable_bucket() {
        let rl = json!({
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "primary": { "usedPercent": 20, "windowDurationMins": 300 },
                    "secondary": null,
                    "credits": { "hasCredits": true, "unlimited": false, "balance": "10.0" }
                }
            }
        });
        let acct = json!({ "planType": "pro", "dailyUsageBuckets": null });
        let r = build_codex_usage_reading(Some(&rl), Some(&acct), None, 1000).unwrap();
        assert_eq!(r["provenance"], "live");
        assert!(r.get("reason").is_none() || r["reason"].is_null());
        let buckets = r["buckets"].as_array().unwrap();
        assert!(!buckets.iter().any(|b| b["id"] == "unavailable"));
    }

    #[test]
    fn codex_usage_both_failed_returns_none() {
        assert!(build_codex_usage_reading(None, None, Some("boom".into()), 1000).is_none());
    }

    #[test]
    fn codex_usage_bank_preserves_prior_reading_on_failed_refresh() {
        let tmp = swarm_temp_dir("codex-bank-b3-").unwrap();
        let banked = json!({
            "fetchedAt": 1000,
            "result": {
                "provider": "codex",
                "fetchedAt": 1000,
                "provenance": "live",
                "exhausted": false,
                "buckets": [{ "id": "codex", "primary": { "usedPercent": 25, "windowDurationMins": 300 } }]
            }
        });
        fs::write(tmp.join("codex-usage.json"), serde_json::to_string(&banked).unwrap()).unwrap();
        let cfg = json!({ "providers": { "codex": { "path": "nonexistent-codex-binary-xyz" } } });
        let snap = fetch_codex_live(&cfg, &tmp);
        assert_eq!(snap.provenance, "stale", "failed refresh over banked reading must serve stale");
        assert!(snap.reason.is_some(), "stale reading after failed refresh must carry reason");
        let on_disk: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(tmp.join("codex-usage.json")).unwrap()).unwrap();
        assert_eq!(on_disk["result"]["buckets"][0]["primary"]["usedPercent"], json!(25));
        assert!(on_disk.get("lastError").is_some(), "failed refresh must record lastError");
        let _ = fs::remove_dir_all(&tmp);
    }
}
