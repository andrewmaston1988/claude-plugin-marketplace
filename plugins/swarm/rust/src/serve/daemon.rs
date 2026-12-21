use std::env;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{TimeZone, Utc};
use serde::{Deserialize, Serialize};

use crate::fsx;
use crate::net;
use crate::process;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PidRecord {
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listening: Option<bool>,
}

pub fn pid_path(home: &Path) -> PathBuf {
    home.join("dashboard.pid")
}

pub fn write_pid(home: &Path, record: &PidRecord) -> std::io::Result<()> {
    let text = format!(
        "{}\n",
        serde_json::to_string(record).map_err(std::io::Error::other)?
    );
    fsx::write_text_atomic(&pid_path(home), &text)
}

pub fn read_pid(home: &Path) -> Option<PidRecord> {
    let raw = fs::read_to_string(pid_path(home)).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let pid = trimmed.parse::<u32>().ok()?;
        return Some(PidRecord {
            pid,
            ..Default::default()
        });
    }
    serde_json::from_str::<PidRecord>(trimmed).ok()
}

pub fn clear_pid(home: &Path) {
    let _ = fs::remove_file(pid_path(home));
}

pub fn is_stale(record: Option<&PidRecord>, installed_version: Option<&str>) -> bool {
    match (record.and_then(|r| r.version.as_deref()), installed_version) {
        (Some(rv), Some(iv)) if !rv.is_empty() && !iv.is_empty() => rv != iv,
        _ => false,
    }
}

pub fn blocks_start(
    record: Option<&PidRecord>,
    installed_version: Option<&str>,
    own_pid: u32,
    alive: bool,
) -> bool {
    let Some(r) = record else { return false };
    if !alive || r.pid == 0 || r.pid == own_pid {
        return false;
    }
    !is_stale(Some(r), installed_version)
}

#[derive(Debug, Clone)]
pub enum BindFailureAction {
    Leave,
    Restore(PidRecord),
    Clear,
}

pub fn bind_failure_record_action(
    current: Option<&PidRecord>,
    prev: Option<&PidRecord>,
    own_pid: u32,
    alive_fn: impl Fn(u32) -> bool,
) -> BindFailureAction {
    if current.map(|r| r.pid) != Some(own_pid) {
        return BindFailureAction::Leave;
    }
    if let Some(p) = prev {
        if p.pid != 0 && p.pid != own_pid && alive_fn(p.pid) {
            let mut restored = p.clone();
            restored.listening = Some(false);
            return BindFailureAction::Restore(restored);
        }
    }
    BindFailureAction::Clear
}

pub fn wait_for_daemon(
    home: &Path,
    exclude_pid: Option<u32>,
    child_pid: Option<u32>,
    fail_on_cleared: bool,
    revert_is_failure: bool,
    deadline: Duration,
) -> Result<PidRecord, String> {
    let start = Instant::now();
    let mut saw_other = false;
    loop {
        let rec = read_pid(home);
        if let Some(cpid) = child_pid {
            if !process::is_alive(cpid) && rec.as_ref().map(|r| r.pid) != Some(cpid) {
                return Err(format!("pid {cpid} died before listening"));
            }
        }
        match rec {
            None => {
                if fail_on_cleared && saw_other {
                    return Err("the pid record was cleared — the replacement failed to start".to_string());
                }
            }
            Some(r) if Some(r.pid) != exclude_pid => {
                saw_other = true;
                if r.listening == Some(true) && process::is_alive(r.pid) {
                    return Ok(r);
                }
                if !process::is_alive(r.pid) {
                    return Err(format!("pid {} died before listening", r.pid));
                }
            }
            Some(_) => {
                if saw_other && revert_is_failure {
                    return Err(
                        "the pid record reverted — the replacement failed and restored the old daemon's record"
                            .to_string(),
                    );
                }
            }
        }
        if start.elapsed() >= deadline {
            return Err(format!(
                "timed out after {}ms waiting for a listening daemon",
                deadline.as_millis()
            ));
        }
        thread::sleep(Duration::from_millis(150));
    }
}

pub fn default_startup_dir() -> Option<PathBuf> {
    env::var_os("APPDATA").map(|a| {
        PathBuf::from(a)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Startup")
    })
}

pub fn launcher_path(startup_dir: &Path) -> PathBuf {
    startup_dir.join("swarm-dashboard.cmd")
}

pub fn launcher_state(startup_dir: Option<&Path>, shim_path: &Path) -> (&'static str, String) {
    let Some(dir) = startup_dir else {
        return ("no-platform", "no Startup folder on this platform".to_string());
    };
    let lp = launcher_path(dir);
    let Ok(body) = fs::read_to_string(&lp) else {
        return ("missing", "not installed".to_string());
    };
    let shim_s = shim_path.to_string_lossy();
    let has_cache = body.contains("plugins\\cache") || body.contains("plugins/cache");
    if body.contains(shim_s.as_ref()) && !has_cache {
        ("ok", lp.display().to_string())
    } else {
        (
            "mispointed",
            format!(
                "{} does not point at {} — re-run serve install-autostart",
                lp.display(),
                shim_path.display()
            ),
        )
    }
}

fn fmt_time(ms: Option<i64>) -> String {
    match ms.and_then(|m| Utc.timestamp_millis_opt(m).single()) {
        Some(dt) => dt.format("%Y-%m-%d %H:%M:%S").to_string(),
        None => "unknown".to_string(),
    }
}

pub fn status_report(
    record: Option<&PidRecord>,
    alive: bool,
    installed_version: Option<&str>,
    port: u16,
    startup_dir: Option<&Path>,
    shim_path: &Path,
) -> (i32, Vec<String>) {
    let Some(rec) = record else {
        return (1, vec!["dashboard: not running".to_string()]);
    };
    if !alive || rec.pid == 0 {
        return (1, vec!["dashboard: not running".to_string()]);
    }
    let live_port = rec.port.unwrap_or(port);
    let mut lines = vec![format!(
        "dashboard: running (pid {}, port {}, started {})",
        rec.pid,
        live_port,
        fmt_time(rec.started_ms)
    )];
    let running_v = rec.version.as_deref();
    match (running_v, installed_version) {
        (Some(rv), Some(iv)) if rv != iv => {
            lines.push(format!(
                "  version: {rv} (stale — installed {iv}; serve restart applies it)"
            ));
        }
        _ => {
            lines.push(format!("  version: {}", running_v.unwrap_or("unknown")));
            if installed_version.is_none() {
                lines.push("  installed version: unknown (registry unreadable)".to_string());
            }
        }
    }
    let (state, detail) = launcher_state(startup_dir, shim_path);
    lines.push(format!(
        "  autostart: {}",
        if state == "ok" {
            format!("installed → {detail}")
        } else {
            detail
        }
    ));
    let scheme = rec.scheme.as_deref().unwrap_or("http");
    for u in net::url_lines(live_port, scheme, None, None) {
        lines.push(format!("  {u}"));
    }
    (0, lines)
}

pub fn probe_port(port: u16, bind: &str, timeout: Duration) -> Result<(), String> {
    let host = if bind.is_empty() || bind == "0.0.0.0" || bind == "::" {
        "127.0.0.1"
    } else {
        bind
    };
    let addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .map_err(|e| format!("{e}"))?;
    TcpStream::connect_timeout(&addr, timeout)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

pub fn host_trust_hint(ca_path: &Path) -> String {
    let p = ca_path.display();
    if cfg!(windows) {
        format!("certutil -addstore -user Root \"{p}\"")
    } else if cfg!(target_os = "macos") {
        format!("security add-trusted-cert -r trustRoot -k ~/Library/Keychains/login.keychain-db \"{p}\"")
    } else {
        format!("copy {p} to /usr/local/share/ca-certificates/ and run update-ca-certificates (or your distro's trust store)")
    }
}

pub fn install_autostart(
    startup_dir: &Path,
    exe_path: &Path,
    args: &[&str],
) -> std::io::Result<(PathBuf, bool)> {
    fs::create_dir_all(startup_dir)?;
    let body = format!(
        "@echo off\r\nstart \"\" /min \"{}\" {}\r\n",
        exe_path.display(),
        args.join(" ")
    );
    let lp = launcher_path(startup_dir);
    let already = fs::read_to_string(&lp).ok().as_deref() == Some(body.as_str());
    if !already {
        fs::write(&lp, body)?;
    }
    Ok((lp, !already))
}

pub fn uninstall_autostart(startup_dir: &Path) -> std::io::Result<(PathBuf, bool)> {
    let lp = launcher_path(startup_dir);
    if !lp.exists() {
        return Ok((lp, false));
    }
    fs::remove_file(&lp)?;
    Ok((lp, true))
}

pub fn config_file_path(state_dir: &Path) -> PathBuf {
    env::var_os("SWARM_CONFIG")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| state_dir.join("config.json"))
}

pub fn set_dashboard_enabled(state_dir: &Path, want: bool) -> Result<PathBuf, crate::error::Error> {
    let path = config_file_path(state_dir);
    let mut doc = fsx::read_json(&path)
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    if !doc.get("dashboard").is_some_and(serde_json::Value::is_object) {
        doc["dashboard"] = serde_json::json!({});
    }
    doc["dashboard"]["enabled"] = serde_json::Value::Bool(want);
    let text = serde_json::to_string_pretty(&doc)
        .map_err(|e| crate::error::Error::new(e.to_string()))?;
    fsx::write_text_atomic(&path, &(text + "\n"))?;
    Ok(path)
}

pub fn installed_version(home: &Path) -> Option<(PathBuf, String)> {
    let reg_override = env::var("SWARM_PLUGIN_REGISTRY").ok();
    let install_path = crate::host::resolve_installed(home, reg_override.as_deref()).ok()?;
    let ver = install_path
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .unwrap_or_default();
    Some((install_path, ver))
}

pub fn print_urls(port: u16, scheme: &str) {
    for u in net::url_lines(port, scheme, None, None) {
        crate::ui::out(&format!("  {u}"));
    }
}

pub fn print_tls_hints(scheme: &str, port: u16, state_dir: &Path) {
    if scheme != "https" {
        return;
    }
    let ca_path = state_dir.join("tls").join("ca.crt");
    let first_url = net::url_lines(port, scheme, None, None)
        .into_iter()
        .next()
        .unwrap_or_else(|| format!("https://localhost:{port}/"));
    crate::ui::out(&format!(
        "dashboard: install the CA on this PC and each phone from {first_url}swarm-ca.crt"
    ));
    crate::ui::out(&format!("  trust it once: {}", host_trust_hint(&ca_path)));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pid_record_roundtrip_and_bare_integer() {
        let dir = env::temp_dir().join(format!("swarm-pid-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let rec = PidRecord {
            pid: 4242,
            port: Some(7331),
            scheme: Some("https".into()),
            version: Some("0.3.0".into()),
            listening: Some(true),
            ..Default::default()
        };
        write_pid(&dir, &rec).unwrap();
        let got = read_pid(&dir).unwrap();
        assert_eq!(got.pid, 4242);
        assert_eq!(got.port, Some(7331));
        assert_eq!(got.listening, Some(true));
        fs::write(pid_path(&dir), "9999\n").unwrap();
        assert_eq!(read_pid(&dir).unwrap().pid, 9999);
        clear_pid(&dir);
        assert!(read_pid(&dir).is_none());
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod extra_tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use serde_json::json;
    use std::fs;

    #[test]
    fn is_stale_detects_version_mismatch() {
        let rec = PidRecord {
            pid: std::process::id(),
            version: Some("0.4.8".to_string()),
            port: Some(7331),
            scheme: Some("https".to_string()),
            listening: Some(true),
            install_path: None,
            started_ms: None,
        };
        assert!(is_stale(Some(&rec), Some("0.4.9")));
        assert!(!is_stale(Some(&rec), Some("0.4.8")));
    }

    #[test]
    fn clear_pid_is_idempotent_and_garbage_pid_returns_none() {
        let tmp = swarm_temp_dir("daemon-pid-").unwrap();
        fs::write(pid_path(&tmp), "not-a-pid-or-json").unwrap();
        assert!(read_pid(&tmp).is_none());
        clear_pid(&tmp);
        clear_pid(&tmp);
        assert!(!pid_path(&tmp).exists());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn set_dashboard_enabled_flips_only_enabled_preserving_other_keys() {
        let tmp = swarm_temp_dir("daemon-cfg-").unwrap();
        fs::write(
            config_file_path(&tmp),
            serde_json::to_string(&json!({ "allowedRoots": ["/code"], "dashboard": { "enabled": true, "port": 7331 } })).unwrap(),
        )
        .unwrap();
        set_dashboard_enabled(&tmp, false).unwrap();
        let after: serde_json::Value = serde_json::from_str(&fs::read_to_string(config_file_path(&tmp)).unwrap()).unwrap();
        assert_eq!(after["dashboard"]["enabled"], json!(false));
        assert_eq!(after["dashboard"]["port"], json!(7331));
        assert_eq!(after["allowedRoots"], json!(["/code"]));
        let _ = fs::remove_dir_all(&tmp);
    }
}
