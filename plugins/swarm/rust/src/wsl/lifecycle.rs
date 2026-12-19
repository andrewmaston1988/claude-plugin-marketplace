use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::time::Duration;

use crate::clock;
use crate::config::wsl_settings;
use crate::fsx;
use crate::wsl::distro::{run_in_distro, shq, token_path};
use crate::wsl::paths::{SERVICE_SHIM, SERVICE_UNIT, SERVICE_UNIT_REL};

/// Escape a value for systemd `ExecStart=` / `Environment=` (`\`, `"`, `%`, `$`).
pub fn systemd_escape(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 4);
    for ch in value.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '%' => out.push_str("%%"),
            '$' => out.push_str("$$"),
            other => out.push(other),
        }
    }
    out
}

/// Generate the systemd user unit running `<copy_dir>/bin/swarm service run` (zero Node).
pub fn render_unit_text(
    copy_dir: &str,
    swarm_home: &str,
    distro: &str,
    login_path: &str,
) -> String {
    let bin = format!("{}/bin/swarm", copy_dir.trim_end_matches('/'));
    format!(
        "[Unit]\n\
Description=Swarm WSL service\n\
After=network.target\n\
\n\
[Service]\n\
Type=simple\n\
Environment=\"SWARM_HOME={}\"\n\
Environment=\"WSL_DISTRO_NAME={}\"\n\
Environment=\"PATH={}\"\n\
ExecStart=\"{}\" service run\n\
Restart=on-failure\n\
RestartSec=2\n\
\n\
[Install]\n\
WantedBy=default.target\n",
        systemd_escape(swarm_home),
        systemd_escape(distro),
        systemd_escape(login_path),
        systemd_escape(&bin),
    )
}

/// Generate the POSIX shim `~/.local/bin/swarm-service` executing `<copy_dir>/bin/swarm` (zero Node).
pub fn render_shim_text(copy_dir: &str) -> String {
    let bin = format!("{}/bin/swarm", copy_dir.trim_end_matches('/'));
    format!("#!/bin/sh\nexec {} service \"$@\"\n", shq(&bin))
}

/// Generate a random 32-byte hex bearer token and write it with private permissions.
pub fn ensure_token(home: &Path) -> Result<String, String> {
    let path = token_path(home);
    if let Ok(raw) = fs::read_to_string(&path) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    let mut raw_bytes = [0u8; 32];
    #[allow(deprecated)]
    rustls::crypto::ring::default_provider()
        .secure_random
        .fill(&mut raw_bytes)
        .map_err(|_| "OS CSPRNG unavailable for bearer token generation".to_string())?;
    let mut token = String::with_capacity(64);
    for b in raw_bytes {
        token.push_str(&format!("{b:02x}"));
    }
    fsx::write_text_atomic(&path, &format!("{token}\n"))
        .map_err(|e| format!("write token {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        if let Ok(user) = std::env::var("USERNAME") {
            let p = path.to_string_lossy().into_owned();
            let grant = format!("{user}:(R,W)");
            let _ = crate::process::run(
                "icacls",
                &[&p, "/inheritance:r", "/grant:r", &grant],
                None,
                Some(Duration::from_secs(10)),
            );
        }
    }
    Ok(token)
}

/// Complete Antigravity vendored copy registration without Node (`swarm service agy-complete <copy> <identity>`).
pub fn complete_agy_registration(copy_dir: &Path, identity: &str) -> Result<bool, String> {
    let pending = copy_dir.join(".swarm-agy-pending");
    if !pending.exists() {
        return Ok(false);
    }
    let agy_bin = copy_dir.join("bin").join("swarm");
    let confirmed = agy_bin.exists();
    let record = json!({
        "identity": identity,
        "complete": confirmed,
        "at": clock::ms_to_iso(clock::now_ms()),
    });
    fsx::write_text_atomic(&pending, &crate::json::to_pretty_js(&record))
        .map_err(|e| format!("update .swarm-agy-pending: {e}"))?;
    Ok(confirmed)
}

pub fn systemctl_user(cfg: &Value, action: &str) -> Result<i32, String> {
    let settings = wsl_settings(cfg).ok_or_else(|| {
        "swarm: no wsl block in config.json — configure wsl.distro first".to_string()
    })?;
    let script = format!("systemctl --user {action} {SERVICE_UNIT}");
    let out = if cfg!(windows) {
        run_in_distro(&settings.distro, &script, Some(Duration::from_secs(30)))
    } else {
        crate::process::run(
            "systemctl",
            &["--user", action, SERVICE_UNIT],
            None,
            Some(Duration::from_secs(30)),
        )
    };
    if !out.stdout.trim().is_empty() {
        crate::ui::out(out.stdout.trim());
    }
    if !out.stderr.trim().is_empty() {
        crate::ui::err(out.stderr.trim());
    }
    Ok(out.status.unwrap_or(1))
}

pub fn install_unit_in_distro(
    cfg: &Value,
    copy_dir: &str,
    swarm_home: &str,
    login_path: &str,
) -> Result<(), String> {
    let settings = wsl_settings(cfg).ok_or_else(|| {
        "swarm: no wsl block in config.json — configure wsl.distro first".to_string()
    })?;
    let unit = render_unit_text(copy_dir, swarm_home, &settings.distro, login_path);
    let shim = render_shim_text(copy_dir);
    let script = format!(
        "mkdir -p ~/{unit_dir} ~/{shim_dir} && printf %s {unit_q} > ~/{unit_rel} && printf %s {shim_q} > ~/{shim_rel} && chmod +x ~/{shim_rel} && systemctl --user daemon-reload && systemctl --user enable --now {unit_name}",
        unit_dir = Path::new(SERVICE_UNIT_REL)
            .parent()
            .unwrap()
            .to_string_lossy(),
        shim_dir = Path::new(SERVICE_SHIM)
            .parent()
            .unwrap()
            .to_string_lossy(),
        unit_q = shq(&unit),
        unit_rel = SERVICE_UNIT_REL,
        shim_q = shq(&shim),
        shim_rel = SERVICE_SHIM,
        unit_name = SERVICE_UNIT,
    );
    let out = if cfg!(windows) {
        run_in_distro(&settings.distro, &script, Some(Duration::from_secs(60)))
    } else {
        crate::process::run("sh", &["-c", &script], None, Some(Duration::from_secs(60)))
    };
    if out.status != Some(0) {
        return Err(format!(
            "install unit failed: {}",
            out.error.unwrap_or_else(|| out.stderr.trim().to_string())
        ));
    }
    Ok(())
}
