#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as config from "../src/config.mjs";

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export const launcherExe = (platform = process.platform) => (platform === "win32" ? "swarm.exe" : "swarm");

// Resolve the state root once against the plugin tree, so a relative SWARM_HOME never
// reaches a forwarded process raw.
export function stateRootFor(pluginRoot = PLUGIN_DIR, env = process.env, _swarmHome = config.swarmHome) {
  const raw = _swarmHome(env);
  if (isAbsolute(raw)) return raw;
  return resolve(pluginRoot, raw).replaceAll("\\", "/");
}

// Probe the native launcher before loading any engine code: the plugin-tree publish
// first, then the read-only publish at <state-root>/bin/<key>/swarm[.exe].
export function findLauncher({ pluginRoot = PLUGIN_DIR, platform = process.platform, env = process.env, _existsSync = existsSync, _fetchStateDir = config.fetchStateDir } = {}) {
  const exe = launcherExe(platform);
  const local = join(pluginRoot, "bin", exe);
  if (_existsSync(local)) return local;
  if (typeof _fetchStateDir !== "function") return null;
  let state = null;
  try {
    state = _fetchStateDir(pluginRoot, env);
  } catch {
    return null;
  }
  if (!state || typeof state.stateRoot !== "string" || typeof state.key !== "string") return null;
  const published = join(state.stateRoot, "bin", state.key, exe);
  return _existsSync(published) ? published : null;
}

export async function runCli({ pluginRoot = PLUGIN_DIR, argv = process.argv.slice(2), env = process.env, platform = process.platform, _existsSync = existsSync, _fetchStateDir = config.fetchStateDir, _spawnSync = spawnSync, _swarmHome = config.swarmHome, _importEngine } = {}) {
  const home = stateRootFor(pluginRoot, env, _swarmHome);
  const childEnv = { ...env, SWARM_HOME: home };
  const launcher = findLauncher({ pluginRoot, platform, env: childEnv, _existsSync, _fetchStateDir });
  if (launcher) {
    const r = _spawnSync(launcher, ["--plugin-root", pluginRoot, ...argv], { stdio: "inherit", env: childEnv, windowsHide: true });
    if (r.status == null) {
      process.stderr.write(`swarm: ${launcher} ended without an exit code${r.error ? ` (${r.error.message})` : r.signal ? ` (killed by ${r.signal})` : ""}\n`);
      return 1;
    }
    return r.status;
  }
  process.env.SWARM_HOME = home;
  const { main } = await (_importEngine ? _importEngine() : import("../scripts/swarm.mjs"));
  return await main();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const code = await runCli();
  setTimeout(() => process.exit(code), 150);
}
