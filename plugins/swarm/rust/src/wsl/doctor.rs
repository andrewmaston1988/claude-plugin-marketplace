use serde_json::Value;
use std::path::Path;

use crate::config::wsl_settings;
use crate::wsl::distro::read_token;
use crate::wsl::plugin_copy::has_executable_binary;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DoctorCheck {
    pub name: String,
    pub ok: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Default)]
pub struct DoctorProbes {
    pub wsl_configured: bool,
    pub distro: Option<String>,
    pub token_present: bool,
    pub health_ok: bool,
    pub health_version: Option<String>,
    pub expected_version: Option<String>,
    pub live_count: usize,
    pub copy_complete: bool,
    pub launcher_present: bool,
    pub agy_state: Option<String>,
}

/// Evaluate structured doctor probes into ordered pass/fail rows (`src/wsl/doctor.mjs`).
pub fn run_doctor(probes: &DoctorProbes) -> Vec<DoctorCheck> {
    let mut out = Vec::new();
    out.push(DoctorCheck {
        name: "wsl config".to_string(),
        ok: probes.wsl_configured,
        detail: if let Some(ref d) = probes.distro {
            format!("distro={d}")
        } else {
            "no wsl block in config.json".to_string()
        },
    });
    out.push(DoctorCheck {
        name: "wsl token".to_string(),
        ok: probes.token_present,
        detail: if probes.token_present {
            "present".to_string()
        } else {
            "missing — run swarm service install".to_string()
        },
    });
    let version_ok = match (&probes.health_version, &probes.expected_version) {
        (Some(got), Some(want)) => got == want,
        (Some(_), None) => true,
        _ => false,
    };
    out.push(DoctorCheck {
        name: "service health".to_string(),
        ok: probes.health_ok && version_ok,
        detail: if !probes.health_ok {
            "unreachable — run swarm service start".to_string()
        } else if !version_ok {
            format!(
                "version mismatch (service={}, local={})",
                probes.health_version.as_deref().unwrap_or("?"),
                probes.expected_version.as_deref().unwrap_or("?")
            )
        } else {
            format!(
                "reachable (version={}, live={})",
                probes.health_version.as_deref().unwrap_or("?"),
                probes.live_count
            )
        },
    });
    out.push(DoctorCheck {
        name: "plugin copy".to_string(),
        ok: probes.copy_complete && probes.launcher_present,
        detail: if !probes.launcher_present {
            "missing executable bin/swarm".to_string()
        } else if !probes.copy_complete {
            "copy pending".to_string()
        } else {
            "complete".to_string()
        },
    });
    if let Some(ref agy) = probes.agy_state {
        out.push(DoctorCheck {
            name: "antigravity copy".to_string(),
            ok: agy == "complete" || agy == "no-record",
            detail: agy.clone(),
        });
    }
    out
}

pub fn collect_local_probes(cfg: &Value, plugin_root: &Path, state_dir: &Path) -> DoctorProbes {
    let settings = wsl_settings(cfg);
    let token_present = read_token(state_dir, true)
        .ok()
        .flatten()
        .is_some_and(|t| !t.is_empty());
    let expected_version = std::fs::read_to_string(plugin_root.join("package.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_string));
    let launcher_present = has_executable_binary(plugin_root)
        || plugin_root.join("bin").join("swarm.exe").is_file();
    let complete_marker = plugin_root.join(".swarm-copy-complete");
    let copy_complete = if complete_marker.exists() {
        true
    } else {
        !plugin_root.join(".swarm-copy-pending").exists() && launcher_present
    };
    let agy_pending = plugin_root.join(".swarm-agy-pending");
    let agy_state = if agy_pending.is_file() {
        let complete = std::fs::read_to_string(&agy_pending)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("complete").and_then(Value::as_bool))
            .unwrap_or(false);
        Some(if complete { "complete" } else { "pending" }.to_string())
    } else {
        Some("no-record".to_string())
    };
    DoctorProbes {
        wsl_configured: settings.is_some(),
        distro: settings.map(|s| s.distro),
        token_present,
        health_ok: false,
        health_version: None,
        expected_version,
        live_count: 0,
        copy_complete,
        launcher_present,
        agy_state,
    }
}
