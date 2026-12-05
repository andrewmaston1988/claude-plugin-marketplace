import { resolve, posix } from "node:path";
import { hostname } from "node:os";
import { hostId } from "./wsl/paths.mjs";
import { toPhysical } from "./path-map.mjs";

// Keys only a top-level manifest may set; a child manifest runs inside its parent's run.
const RUN_KEYS = ["resultsDir", "concurrency", "digest", "cwd", "host"];
// `description` is free text for the author — nothing reads it.
const TOP_KEYS = ["tasks", "goal", "timeoutMs", "description", ...RUN_KEYS];

// An unread key is a field the author thinks is live — a silently ignored `cwd` ran
// every leaf in the wrong repo.
function checkUnknownKeys(raw, where, errors) {
  for (const key of Object.keys(raw)) {
    if (TOP_KEYS.includes(key)) continue;
    errors.push(`${where}unknown top-level key '${key}' — a manifest's top level takes only ${TOP_KEYS.join(", ")}; per-task fields go inside each task, e.g. {"cwd": "C:/code/repo", "tasks": [{"id": "a", "prompt": "…"}]}`);
  }
}

// A path as the physical file it names. Under a map that is POSIX, so it resolves as
// POSIX on any host; off-map this is plain resolve.
export function resolvePhysical(map, base, p) {
  const physical = toPhysical(map, p);
  return map !== null && physical.startsWith("/") ? posix.normalize(physical) : resolve(base, physical);
}

// Validates the top-level keys and returns the manifest's effective cwd: its `cwd`,
// resolved against the dispatch cwd, runs the manifest as if swarm were launched there.
export function manifestCwd(raw, cwd, errors, map = null) {
  checkUnknownKeys(raw, "", errors);
  if (raw.cwd === undefined) return cwd;
  if (typeof raw.cwd === "string" && raw.cwd) return resolvePhysical(map, cwd, raw.cwd);
  errors.push(`cwd must be a non-empty path string — e.g. "cwd": "C:/code/repo" (got ${JSON.stringify(raw.cwd)})`);
  return cwd;
}

export function checkChildTopKeys(raw, where, errors) {
  for (const key of RUN_KEYS) {
    if (raw[key] !== undefined) errors.push(`${where}may not set ${key} — the parent owns the run`);
  }
  checkUnknownKeys(raw, where, errors);
}

// The machine a manifest may pin itself to: "windows" or "wsl". Absent leaves the
// config to decide, which is recorded as null.
export function manifestHost(raw, errors) {
  if (raw.host === undefined) return null;
  if (raw.host === "windows" || raw.host === "wsl") return raw.host;
  errors.push(`host must be "windows" or "wsl" (got ${JSON.stringify(raw.host)})`);
  return null;
}

export function checkHostMatch(host, errors, { platform = process.platform, env = process.env } = {}) {
  if (host === null) return;
  const kind = platform === "win32" ? "windows" : platform === "linux" && env.WSL_DISTRO_NAME ? "wsl" : "linux";
  if (host === kind) return;
  const label = env.WSL_DISTRO_NAME ? hostId(env) : `${platform}:${hostname()}`;
  const fix = host === "windows" ? "dispatch this manifest from a Windows session" : "set wsl.distro in ~/.swarm/config.json, or drop the key";
  errors.push(`host is "${host}" but this engine runs on ${label} — ${fix}`);
}
