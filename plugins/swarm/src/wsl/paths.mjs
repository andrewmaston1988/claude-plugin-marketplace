import os from "node:os";

// The service's own entry point in the distro, home-relative. It is not `swarm`, so a swarm
// plugin installed in the distro's own Claude keeps `~/.local/bin/swarm` for itself.
export const SERVICE_SHIM = ".local/bin/swarm-service";

export const isWindowsPath = (p) => /^[A-Za-z]:[\\/]/.test(p);

export function winToWsl(p, mountRoot = "/mnt") {
  if (!isWindowsPath(p)) return p;
  return `${mountRoot}/${p[0].toLowerCase()}/${p.slice(3).replace(/\\/g, "/")}`;
}

export function wslToWin(p, mountRoot = "/mnt") {
  const prefix = `${mountRoot}/`;
  if (!p.startsWith(prefix)) return null;
  const rest = p.slice(prefix.length);
  if (!/^[A-Za-z]\//.test(rest)) return null;
  return `${rest[0].toUpperCase()}:\\${rest.slice(2).replace(/\//g, "\\")}`;
}

export function hostId(env = process.env, hostname = os.hostname()) {
  return env.WSL_DISTRO_NAME ? `wsl:${env.WSL_DISTRO_NAME}` : `${process.platform}:${hostname}`;
}
