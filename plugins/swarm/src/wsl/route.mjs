// Decides where a request runs: on this machine, or forwarded to the WSL service. Forwarding
// itself lives in client.mjs.
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { wslSettings } from "../config.mjs";
import { readEngineLock } from "../engine-lock.mjs";
import { readManifestJson } from "../manifest.mjs";
import { manifestCwd } from "../manifest-top.mjs";
import { resolveRef } from "../registry.mjs";
import { readWslRecord } from "../wsl-record.mjs";

export const FORWARDED = new Set(["validate", "run", "ask", "prune", "wait", "models", "quota", "usage", "mcp", "plugins"]);

// A child manifest runs inside its parent's run, so it may not pin a host, and one the route cannot
// parse cannot be trusted to say where it runs. Both are refused here, naming the child, before
// any request is sent.
function checkChildManifests(raw, manifestPath, source, cwd) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
  const base = source === "path" ? manifestCwd(raw, cwd, []) : dirname(manifestPath);
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  for (const task of tasks) {
    if (typeof task?.manifest !== "string" || !task.manifest) continue;
    const childPath = resolve(base, task.manifest);
    let child;
    try {
      child = readManifestJson(childPath);
    } catch (err) {
      if (err instanceof SyntaxError) throw new Error(`child manifest ${childPath} is not valid JSON — ${err.message}`);
      continue;
    }
    if (child?.host !== undefined) throw new Error(`child manifest ${childPath} may not set host — the parent owns the run`);
  }
}

// Read silently: the `resolved:` line is printed once, by the command that runs.
// A missing manifest gives null and the engine reports it; a malformed one throws
// naming the file, because it cannot be trusted to say where it runs.
export function readManifestHost(cmd, rest, cwd) {
  if (cmd !== "run" && cmd !== "validate") return null;
  if (!rest[0]) return null;
  const { path, source } = resolveRef(rest[0], cwd, process.env);
  let raw;
  try {
    raw = readManifestJson(path);
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`manifest ${path} is not valid JSON — ${err.message}`);
    if (err.code === "ENOENT") return null;
    throw err;
  }
  checkChildManifests(raw, path, source, cwd);
  return raw?.host === "windows" || raw?.host === "wsl" ? raw.host : null;
}

export function shouldForward(cmd, cfg, { platform = process.platform, env = process.env, host = null } = {}) {
  if (host === "windows") return false;
  const wsl = wslSettings(cfg);
  if (wsl === null || !FORWARDED.has(cmd)) return false;
  if (platform === "win32") return true;
  if (platform !== "linux" || !env.WSL_DISTRO_NAME) return false;
  if (env.WSL_DISTRO_NAME === wsl.distro) return true;
  throw new Error(`wsl.distro is "${wsl.distro}", but this session runs in "${env.WSL_DISTRO_NAME}" — requests must come from Windows or that distro`);
}

// A run dir is started once it exists as a directory with anything in it.
const isStarted = (dir) => existsSync(dir) && statSync(dir).isDirectory() && readdirSync(dir).length > 0;

export const STAYS_PUT = "its trees and leaf sessions stay where they were made";

/** The one wording for a run resumed away from where it started: where it started, then the remedy. */
export const startedRefusal = (started, remedy) => `this run started ${started}; ${remedy}`;

const refusalFor = (where, host) => startedRefusal(`on ${where}`, `host "${host}" cannot resume it — ${STAYS_PUT}. Set a new resultsDir`);

// A run started in WSL leaves a wsl.json record behind once the engine exits, and its engine.lock
// names the host from the claim on, so a crashed run still shows where it started.
export function affinityFor(resultsDir, host) {
  if (!isStarted(resultsDir)) return { route: null, notice: null, refusal: null };
  const record = readWslRecord(resultsDir);
  const lockHost = readEngineLock(resultsDir)?.host ?? null;
  if (record === null && !lockHost?.startsWith("wsl:")) {
    if (host === "wsl") return { route: null, notice: null, refusal: refusalFor("windows", host) };
    return { route: "local", notice: "resuming on Windows, where this run started", refusal: null };
  }
  if (host === "windows") return { route: null, notice: null, refusal: refusalFor(record ? (record.host ?? "wsl") : lockHost, host) };
  return { route: "forward", notice: null, refusal: null };
}
