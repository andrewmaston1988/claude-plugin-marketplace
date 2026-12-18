use std::path::Path;
use std::process::Command;
use std::time::Duration;

use serde_json::{Value, json};
use x509_parser::pem::parse_x509_pem;
use x509_parser::prelude::{FromDer, X509Certificate};

use crate::net;
use crate::process;
use crate::serve::daemon::{self, PidRecord};
use crate::serve::log::DaemonLog;
use crate::serve::model::ModelHost;
use crate::serve::serve_now_ms;
use crate::serve::tls;
use crate::ui;

#[derive(Debug, Clone)]
pub struct DoctorCheck {
    pub name: String,
    pub status: String,
    pub detail: String,
}

impl DoctorCheck {
    fn new(name: impl Into<String>, status: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            status: status.into(),
            detail: detail.into(),
        }
    }
}

pub fn host_trust_check(ca_path: &Path) -> DoctorCheck {
    let hint = daemon::host_trust_hint(ca_path);
    if !cfg!(windows) {
        let plat = if cfg!(target_os = "macos") {
            "darwin"
        } else {
            "linux"
        };
        return DoctorCheck::new(
            "tls-host-trust",
            "unknown",
            format!("not verifiable on {plat} — trust it once: {hint}"),
        );
    }
    let serial = std::fs::read_to_string(ca_path).ok().and_then(|pem| {
        let (_, p) = parse_x509_pem(pem.as_bytes()).ok()?;
        let (_, c) = X509Certificate::from_der(&p.contents).ok()?;
        Some(c.raw_serial_as_string().replace(':', ""))
    });
    let Some(serial) = serial else {
        return DoctorCheck::new(
            "tls-host-trust",
            "unknown",
            format!(
                "no CA at {} — start the dashboard with dashboard.https, then: {hint}",
                ca_path.display()
            ),
        );
    };
    let status = Command::new("certutil")
        .args(["-user", "-verifystore", "Root", &serial])
        .output();
    match status {
        Ok(o) if o.status.success() => {
            DoctorCheck::new("tls-host-trust", "pass", "the root is trusted for this user")
        }
        _ => DoctorCheck::new(
            "tls-host-trust",
            "fail",
            format!("the root is not in this user's Root store — run: {hint}"),
        ),
    }
}

fn read_firewall_rule(port: u16) -> DoctorCheck {
    if !cfg!(windows) {
        return DoctorCheck::new("firewall", "pass", "\"swarm dashboard\" rule present");
    }
    let out = Command::new("netsh")
        .args(["advfirewall", "firewall", "show", "rule", "name=swarm dashboard"])
        .output();
    match out {
        Ok(o) if o.status.success() => {
            DoctorCheck::new("firewall", "pass", "\"swarm dashboard\" rule present")
        }
        Ok(o) => {
            let text = String::from_utf8_lossy(&o.stdout);
            if text.contains("No rules match") {
                DoctorCheck::new(
                    "firewall",
                    "fail",
                    format!(
                        "no \"swarm dashboard\" rule — run (elevated): {}",
                        net::firewall_hint(port)
                    ),
                )
            } else {
                DoctorCheck::new(
                    "firewall",
                    "unknown",
                    "cannot read the rule — elevated netsh may be required",
                )
            }
        }
        Err(e) => DoctorCheck::new(
            "firewall",
            "unknown",
            format!("cannot read the rule ({e}) — elevated netsh may be required"),
        ),
    }
}

pub fn run_doctor(
    plugin_root: &Path,
    state_dir: &Path,
    installed_ver: Option<&str>,
    port: u16,
    bind: &str,
    shim_path: &Path,
) -> i32 {
    let rec: Option<PidRecord> = daemon::read_pid(state_dir);
    let alive = rec
        .as_ref()
        .is_some_and(|r| r.pid != 0 && process::is_alive(r.pid));
    let live_port = rec.as_ref().and_then(|r| r.port).unwrap_or(port);
    let scheme = rec
        .as_ref()
        .and_then(|r| r.scheme.as_deref())
        .unwrap_or("http");
    let startup_dir = daemon::default_startup_dir();

    let mut checks: Vec<DoctorCheck> = Vec::new();
    match daemon::probe_port(live_port, bind, Duration::from_secs(2)) {
        Ok(()) => checks.push(DoctorCheck::new(
            "port",
            "pass",
            format!("reachable on {live_port}"),
        )),
        Err(_) => checks.push(DoctorCheck::new(
            "port",
            "fail",
            format!("nothing listening on {live_port}"),
        )),
    }
    checks.push(if alive {
        DoctorCheck::new(
            "pid",
            "pass",
            format!("pid {} alive", rec.as_ref().unwrap().pid),
        )
    } else {
        DoctorCheck::new(
            "pid",
            "fail",
            "no live daemon — start with: swarm serve --daemon",
        )
    });

    let (l_state, l_detail) = daemon::launcher_state(startup_dir.as_deref(), shim_path);
    checks.push(DoctorCheck::new(
        "autostart",
        match l_state {
            "ok" => "pass",
            "no-platform" => "unknown",
            _ => "fail",
        },
        l_detail,
    ));

    let running_v = rec.as_ref().and_then(|r| r.version.as_deref());
    checks.push(if !alive {
        DoctorCheck::new("version", "unknown", "not running")
    } else if running_v.is_none() {
        DoctorCheck::new(
            "version",
            "unknown",
            "running record predates version tracking — serve restart upgrades it",
        )
    } else if installed_ver.is_none() {
        DoctorCheck::new("version", "unknown", "registry unreadable")
    } else if running_v == installed_ver {
        DoctorCheck::new("version", "pass", running_v.unwrap_or(""))
    } else {
        DoctorCheck::new(
            "version",
            "fail",
            format!(
                "running {}, installed {} — serve restart applies it",
                running_v.unwrap_or(""),
                installed_ver.unwrap_or("")
            ),
        )
    });

    if scheme == "https" {
        let names = net::lan_names(None, None);
        let t = tls::cert_status(state_dir, &names, serve_now_ms());
        checks.push(DoctorCheck::new(
            "tls",
            t.get("status").and_then(Value::as_str).unwrap_or("fail"),
            t.get("detail").and_then(Value::as_str).unwrap_or(""),
        ));
        checks.push(host_trust_check(&state_dir.join("tls").join("ca.crt")));
    }

    checks.push(read_firewall_rule(live_port));

    // Probe enabled providers via the Stage 4 model host.
    let dlog = DaemonLog::new(state_dir);
    let model = ModelHost::start(plugin_root.to_path_buf(), state_dir.to_path_buf(), dlog);
    if let Ok(Value::Array(probes)) = model.call("provider_probe", json!({})) {
        for p in probes {
            let id = p.get("id").and_then(Value::as_str).unwrap_or("unknown");
            let probed = p.get("probed").and_then(Value::as_bool).unwrap_or(false);
            let ok = p.get("ok").and_then(Value::as_bool).unwrap_or(false);
            let detail = p
                .get("detail")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty());
            let (st, det) = if !probed {
                ("unknown", "no preflight to run".to_string())
            } else if ok {
                ("pass", "preflight passed".to_string())
            } else {
                ("fail", detail.unwrap_or("preflight failed").to_string())
            };
            checks.push(DoctorCheck::new(format!("provider:{id}"), st, det));
        }
    }
    model.close();

    for c in &checks {
        let icon = match c.status.as_str() {
            "pass" => "✓",
            "unknown" => "⚠",
            _ => "✗",
        };
        ui::out(&format!("{icon} {}: {}", c.name, c.detail));
    }
    let failed = checks.iter().filter(|c| c.status == "fail").count();
    if failed > 0 {
        ui::out(&format!("{failed} check(s) failed"));
        1
    } else {
        ui::out("all checks passed");
        0
    }
}
