use std::env;
use std::fs;
use std::path::Path;

use crate::error::Error;
use crate::fsx;
use crate::paths;
use crate::ui;

const RESOLVER_NAME: &str = if cfg!(windows) {
    "swarm-resolver.exe"
} else {
    "swarm-resolver"
};

pub fn bash_wrapper(resolver_path: &Path) -> String {
    let display = resolver_path.to_string_lossy().replace('\\', "/");
    format!("#!/usr/bin/env bash\nexec \"{display}\" bin/swarm.mjs \"$@\"\n")
}

#[cfg(windows)]
pub fn cmd_wrapper() -> &'static str {
    "@echo off\r\n\"%~dp0swarm-resolver.exe\" bin/swarm.mjs %*\r\n"
}

#[cfg(unix)]
fn set_exec(path: &Path) -> Result<(), Error> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    Ok(())
}

#[cfg(not(unix))]
fn set_exec(_path: &Path) -> Result<(), Error> {
    Ok(())
}

pub fn run() -> Result<i32, Error> {
    let home = paths::home()?;
    let user_bin = home.join(".local").join("bin");
    fs::create_dir_all(&user_bin)?;

    let exe = env::current_exe()?;
    let resolver_path = user_bin.join(RESOLVER_NAME);
    let resolver_existed = resolver_path.exists();
    fsx::copy_binary_atomic(&exe, &resolver_path)?;
    ui::out(&format!(
        "install: {} {}",
        if resolver_existed { "refreshed" } else { "wrote" },
        resolver_path.display()
    ));

    let bash_path = user_bin.join("swarm");
    let bash_existed = bash_path.exists();
    fs::write(&bash_path, bash_wrapper(&resolver_path))?;
    set_exec(&bash_path)?;
    ui::out(&format!(
        "install: {} {}",
        if bash_existed { "refreshed" } else { "wrote" },
        bash_path.display()
    ));

    #[cfg(windows)]
    {
        let cmd_path = user_bin.join("swarm.cmd");
        let cmd_existed = cmd_path.exists();
        fs::write(&cmd_path, cmd_wrapper())?;
        ui::out(&format!(
            "install: {} {}",
            if cmd_existed { "refreshed" } else { "wrote" },
            cmd_path.display()
        ));
    }

    ui::out("install: `swarm` now resolves the active plugin install on every run, so plugin updates never break it. Requires ~/.local/bin on PATH (this command never edits a shell profile).");
    Ok(0)
}
