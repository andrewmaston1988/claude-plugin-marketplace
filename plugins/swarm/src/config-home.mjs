import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

// The plugin root (plugins/swarm), used as the base for a relative SWARM_HOME.
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// A windows drive spelling is absolute even off win32 — configs move between hosts, and
// path.isAbsolute reads "C:/code" as relative on POSIX.
export const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

// One normalized spelling for a path: `/` separators, repeated separators collapsed, no
// trailing separator (a bare root keeps its slash).
function normalizeStoredPath(value) {
  const slashed = value.replaceAll("\\", "/");
  const unc = slashed.startsWith("//") ? "//" : "";
  let out = unc + (unc ? slashed.slice(2) : slashed).replace(/\/{2,}/g, "/");
  out = out.replace(/\/+$/, "");
  if (!out) return "/";
  if (/^[A-Za-z]:$/.test(out)) return `${out}/`;
  return out;
}

function normalizeStateRoot(raw, pluginRoot = PLUGIN_ROOT) {
  const slashed = raw.replaceAll("\\", "/");
  if (WINDOWS_DRIVE.test(slashed) || isAbsolute(slashed)) return normalizeStoredPath(slashed);
  return normalizeStoredPath(resolve(pluginRoot, raw));
}

// The install key is the physical install path: symlinks resolved, `/` separators,
// repeated separators collapsed, trailing separator stripped, Windows ASCII lowercased.
function installKeyFor(pluginRoot) {
  const raw = isAbsolute(pluginRoot) || WINDOWS_DRIVE.test(pluginRoot) ? pluginRoot : resolve(pluginRoot);
  const slashed = raw.replaceAll("\\", "/");
  let physical = slashed;
  if (!(WINDOWS_DRIVE.test(slashed) && process.platform !== "win32")) {
    try {
      physical = realpathSync.native(raw);
    } catch {
      /* missing path: fall back to its literal normalized spelling */
    }
  }
  let installKey = normalizeStoredPath(physical);
  if (process.platform === "win32") installKey = installKey.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return createHash("sha256").update(installKey, "utf8").digest("hex").slice(0, 12);
}

// ~/.swarm — overridable via SWARM_HOME so tests never touch the real home dir. A
// relative SWARM_HOME resolves against the plugin root, never the caller's cwd.
export function swarmHome(env = process.env) {
  return env.SWARM_HOME ? normalizeStateRoot(env.SWARM_HOME) : normalizeStoredPath(join(homedir(), ".swarm"));
}

// The state root plus this install's key: `<state-root>`, the 12-hex install key, and
// `<state-root>/fetch/<key>` for fetch logs, locks and admission buckets.
export function fetchStateDir(pluginRoot, env = process.env) {
  const stateRoot = env.SWARM_HOME ? normalizeStateRoot(env.SWARM_HOME, pluginRoot) : normalizeStoredPath(join(homedir(), ".swarm"));
  const key = installKeyFor(pluginRoot);
  return { stateRoot, key, fetchDir: normalizeStoredPath(join(stateRoot, "fetch", key)) };
}
