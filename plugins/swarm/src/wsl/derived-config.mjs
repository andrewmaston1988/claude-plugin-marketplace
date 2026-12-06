import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, posix } from "node:path";
import { wslSettings } from "../config.mjs";
import { rewritePathText, winToWsl } from "./paths.mjs";

const expandHome = (path) => (path.startsWith("~/") ? posix.join(homedir(), path.slice(2)) : path);

export function deriveConfig(winCfg, translate = winToWsl) {
  const settings = wslSettings(winCfg);
  if (!settings) throw new Error('deriveConfig needs a wsl block — e.g. "wsl": {"distro": "my-distro"} in ~/.swarm/config.json');
  const cfg = structuredClone(winCfg);
  const overridden = new Set(Object.keys(settings.overrides));
  cfg.treeRoot = expandHome(settings.treeRoot);
  for (const [key, value] of Object.entries(settings.overrides)) cfg[key] = structuredClone(value);
  if (!overridden.has("notifyCmd") && typeof cfg.notifyCmd === "string") cfg.notifyCmd = rewritePathText(cfg.notifyCmd, translate);
  if (!overridden.has("claudePath") && typeof cfg.claudePath === "string") cfg.claudePath = translate(cfg.claudePath);
  for (const provider of Object.values(cfg.providers ?? {})) {
    if (typeof provider.path === "string") provider.path = translate(provider.path);
    const cloud = provider.cloud?.ollama;
    if (typeof cloud?.cookiePath === "string") cloud.cookiePath = translate(cloud.cookiePath);
  }
  if (!overridden.has("projects") && Array.isArray(cfg.projects)) {
    for (const project of cfg.projects) {
      if (typeof project.hooks?.preToolUse === "string") project.hooks.preToolUse = rewritePathText(project.hooks.preToolUse, translate);
    }
  }
  // The engine runs inside the distro; a wsl block would forward it straight back to the service.
  cfg.wsl = null;
  return cfg;
}

// Private to the user: the config can carry the dashboard token.
export function writeDerivedConfig(cfg, path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  return path;
}
