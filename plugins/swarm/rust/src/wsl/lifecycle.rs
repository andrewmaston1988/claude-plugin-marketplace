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
KillMode=process\n\
MemoryMax=75%\n\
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
/// Exports `SWARM_HOME` so `swarm-service hold` and manual invocations find config + token.
pub fn render_shim_text(copy_dir: &str, swarm_home: &str) -> String {
    let bin = format!("{}/bin/swarm", copy_dir.trim_end_matches('/'));
    format!(
        "#!/bin/sh\nexport SWARM_HOME={}\nexec {} service \"$@\"\n",
        shq(swarm_home),
        shq(&bin)
    )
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

/// Generate the POSIX shell script that syncs the plugin tree into WSL, removes any
/// Windows-only `bin/swarm.exe`, fetches the Linux `bin/swarm` binary when absent via
/// `bin/fetch-binary.sh` (which also stamps `.swarm-copy-complete`), and fails loudly
/// if `bin/swarm` is still not executable.
pub fn render_install_sync_script(
    src_wsl: &str,
    copy_dir: &str,
    distro_home: &str,
    swarm_home: &str,
    identity: &str,
) -> String {
    let dst = copy_dir.trim_end_matches('/');
    let home = distro_home.trim_end_matches('/');
    let bin = format!("{dst}/bin/swarm");
    let win_exe = format!("{dst}/bin/swarm.exe");
    let fetcher = format!("{dst}/bin/fetch-binary.sh");
    let manifest = format!("{dst}/bin/release.json");
    let fetch_dir = format!("{home}/.swarm/fetch/{identity}");
    let fallback = format!("{home}/.swarm/bin/{identity}/swarm");
    let fetch_log = format!("{fetch_dir}/fetch.log");
    format!(
        "mkdir -p {dst_q} && cp -r {src_q}/. {dst_q}/ && rm -f {exe_q} && \
         if [ ! -x {bin_q} ]; then \
           sh {fetcher_q} {fetch_dir_q} {swarm_home_q} {manifest_q} {bin_q} {fallback_q} {dst_q} {id_q}; \
         fi && \
         if [ ! -x {bin_q} ]; then \
           echo {err_q} >&2; exit 1; \
         fi",
        dst_q = shq(dst),
        src_q = shq(src_wsl.trim_end_matches('/')),
        exe_q = shq(&win_exe),
        bin_q = shq(&bin),
        fetcher_q = shq(&fetcher),
        fetch_dir_q = shq(&fetch_dir),
        swarm_home_q = shq(swarm_home),
        manifest_q = shq(&manifest),
        fallback_q = shq(&fallback),
        id_q = shq(identity),
        err_q = shq(&format!(
            "swarm: Linux binary {bin} missing or not executable after fetch — see {fetch_log}"
        )),
    )
}

/// Generate the POSIX shell script that writes the systemd unit + shim, reloads systemd,
/// enables the unit, and restarts it so upgrades switch immediately to the new copy.
pub fn render_install_unit_script(unit: &str, shim: &str) -> String {
    format!(
        "mkdir -p ~/{unit_dir} ~/{shim_dir} && printf %s {unit_q} > ~/{unit_rel} && printf %s {shim_q} > ~/{shim_rel} && chmod +x ~/{shim_rel} && systemctl --user daemon-reload && systemctl --user enable {unit_name} && systemctl --user restart {unit_name}",
        unit_dir = Path::new(SERVICE_UNIT_REL)
            .parent()
            .unwrap()
            .to_string_lossy(),
        shim_dir = Path::new(SERVICE_SHIM)
            .parent()
            .unwrap()
            .to_string_lossy(),
        unit_q = shq(unit),
        unit_rel = SERVICE_UNIT_REL,
        shim_q = shq(shim),
        shim_rel = SERVICE_SHIM,
        unit_name = SERVICE_UNIT,
    )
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
    let shim = render_shim_text(copy_dir, swarm_home);
    let script = render_install_unit_script(&unit, &shim);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::temp_dir::swarm_temp_dir;
    use std::fs;

    #[test]
    fn wsl_lifecycle_unit_has_killmode_and_memorymax_and_token_is_idempotent() {
        let unit = render_unit_text("/home/u/.swarm/copies/0.4.8", "/home/u/.swarm", "ubuntu", "/usr/bin");
        assert!(unit.contains("KillMode=process"));
        assert!(unit.contains("MemoryMax=75%"));

        let tmp = swarm_temp_dir("wsl-tok-").unwrap();
        let t1 = ensure_token(&tmp).unwrap();
        assert_eq!(t1.len(), 64);
        let t2 = ensure_token(&tmp).unwrap();
        assert_eq!(t1, t2, "ensure_token must be idempotent");
        let _ = fs::remove_dir_all(&tmp);
    }
}
