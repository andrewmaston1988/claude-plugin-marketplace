import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix } from "node:path";
import { wslSettings } from "../config.mjs";
import { winToWsl } from "./paths.mjs";

const WINDOWS_DRIVE_PATH = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"']*/g;

const rewriteDrivePaths = (cmd) => cmd.replace(WINDOWS_DRIVE_PATH, (token) => winToWsl(token));

const expandHome = (path) => (path.startsWith("~/") ? posix.join(homedir(), path.slice(2)) : path);

export function deriveConfig(winCfg) {
  const settings = wslSettings(winCfg);
  if (!settings) throw new Error('deriveConfig needs a wsl block — e.g. "wsl": {"distro": "my-distro"} in ~/.swarm/config.json');
  const cfg = structuredClone(winCfg);
  const overridden = new Set(Object.keys(settings.overrides));
  cfg.treeRoot = expandHome(settings.treeRoot);
  for (const [key, value] of Object.entries(settings.overrides)) cfg[key] = structuredClone(value);
  if (!overridden.has("notifyCmd") && typeof cfg.notifyCmd === "string") cfg.notifyCmd = rewriteDrivePaths(cfg.notifyCmd);
  if (!overridden.has("projects") && Array.isArray(cfg.projects)) {
    for (const project of cfg.projects) {
      if (typeof project.hooks?.preToolUse === "string") project.hooks.preToolUse = rewriteDrivePaths(project.hooks.preToolUse);
    }
  }
  // The engine runs inside the distro; a wsl block would forward it straight back to the service.
  cfg.wsl = null;
  return cfg;
}

// Private to the user: the config can carry the dashboard token.
export function writeDerivedConfig(winCfg, path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  writeFileSync(path, JSON.stringify(deriveConfig(winCfg), null, 2) + "\n", { mode: 0o600 });
  return path;
}
