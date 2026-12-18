use std::env;
use std::path::Path;

use serde_json::json;

use crate::fsx;
use crate::node;
use crate::serve::assets;
use crate::serve::daemon;

pub fn launch_tray(
    home: &Path,
    plugin_root: &Path,
    port: u16,
    shim_path: &Path,
    tray_enabled: bool,
    disabled: bool,
) -> Result<(), String> {
    if !tray_enabled {
        return Ok(());
    }
    let test_ctx = env::var("NODE_TEST_CONTEXT").ok().filter(|s| !s.is_empty());
    let recorder = env::var("SWARM_SERVE_TEST_TRAY")
        .ok()
        .filter(|s| !s.is_empty());
    if !cfg!(windows) && !(test_ctx.is_some() && recorder.is_some()) {
        return Ok(());
    }
    daemon::ensure_shim(home, plugin_root).map_err(|e| format!("tray not started: {e}"))?;
    let icon_path = home.join("dashboard-icon.png");
    if let Some(bytes) = assets::brand_bytes("swarm-32.png") {
        fsx::write_bytes_atomic(&icon_path, bytes).map_err(|e| format!("tray not started: {e}"))?;
    }
    let tray_script = plugin_root.join("src").join("serve").join("tray.ps1");
    let state_env = crate::paths::state_env(home);
    let node_exe = node::resolve(plugin_root, home, &state_env)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "node".to_string());
    let mut tray_args: Vec<String> = vec![
        "/c".into(),
        "start".into(),
        "".into(),
        "/min".into(),
        "powershell.exe".into(),
        "-WindowStyle".into(),
        "Hidden".into(),
        "-NonInteractive".into(),
        "-File".into(),
        tray_script.to_string_lossy().into_owned(),
        "-PidFile".into(),
        daemon::pid_path(home).to_string_lossy().into_owned(),
        "-NodeExe".into(),
        node_exe,
        "-ShimPath".into(),
        shim_path.to_string_lossy().into_owned(),
        "-Port".into(),
        port.to_string(),
        "-IconPath".into(),
        icon_path.to_string_lossy().into_owned(),
        "-SwarmHome".into(),
        home.to_string_lossy().into_owned(),
    ];
    if disabled {
        tray_args.push("-Disabled".into());
    }
    if test_ctx.is_some() {
        if let Some(rec_path) = recorder {
            let line = serde_json::to_string(&json!({ "argv": tray_args })).unwrap_or_default();
            fsx::append_line(Path::new(&rec_path), &line)
                .map_err(|e| format!("tray not started: {e}"))?;
        }
        return Ok(());
    }
    #[cfg(windows)]
    {
        let os_args: Vec<std::ffi::OsString> = tray_args.iter().map(std::ffi::OsString::from).collect();
        crate::process::spawn_detached(std::ffi::OsStr::new("cmd.exe"), &os_args, &[], None)
            .map_err(|e| format!("tray not started: {e}"))?;
    }
    Ok(())
}
