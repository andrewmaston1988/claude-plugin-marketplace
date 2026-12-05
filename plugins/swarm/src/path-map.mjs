// The logical→physical path map a WSL run carries in SWARM_PATH_MAP. A logical path is
// the Windows spelling the operator uses; a physical path is where the same tree lives
// inside the distro; a snapshot is the throwaway copy a run works in.
import { isWindowsPath, winToWsl, wslToWin } from "./wsl/paths.mjs";

// { logical, physical, head, snapshot }; head and snapshot are null when absent.
export function loadPathMap(env = process.env) {
  const raw = env.SWARM_PATH_MAP;
  if (!raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) { throw new Error(`SWARM_PATH_MAP is not valid JSON: ${err.message}`); }
  if (!Array.isArray(parsed?.entries)) throw new Error('SWARM_PATH_MAP must be {"entries":[...]}');
  return parsed.entries.map((e) => {
    if (typeof e?.logical !== "string" || typeof e?.physical !== "string") {
      throw new Error("SWARM_PATH_MAP entries need string logical and physical paths");
    }
    return { logical: e.logical, physical: e.physical, head: e.head ?? null, snapshot: e.snapshot ?? null };
  });
}

const winKey = (s) => s.replace(/\\/g, "/").toLowerCase();

// The part of a Windows path below a logical prefix, or null. Case-insensitive, either separator,
// and the prefix must end on a separator boundary so C:/code/repo2 is not under C:/code/repo.
function winRestUnder(p, logical) {
  if (winKey(p.slice(0, logical.length)) !== winKey(logical)) return null;
  const rest = p.slice(logical.length);
  return rest === "" || /^[\\/]/.test(rest) ? rest : null;
}

// The part of a POSIX path below a physical prefix, or null.
function restUnder(p, prefix) {
  if (p === prefix) return "";
  return p.startsWith(`${prefix}/`) ? p.slice(prefix.length) : null;
}

function longestPhysical(map, p) {
  let best = null;
  for (const entry of map ?? []) {
    const rest = restUnder(p, entry.physical);
    if (rest !== null && (!best || entry.physical.length > best.entry.physical.length)) best = { entry, rest };
  }
  return best;
}

export function toPhysical(map, p) {
  if (map === null) return p;
  const win = wslToWin(p) ?? p;
  let best = null;
  for (const entry of map) {
    const rest = winRestUnder(win, entry.logical);
    if (rest !== null && (!best || entry.logical.length > best.entry.logical.length)) best = { entry, rest };
  }
  if (best) return best.entry.physical + best.rest.replace(/\\/g, "/");
  return isWindowsPath(win) ? winToWsl(win) : win;
}

export function toLogical(map, p) {
  let best = null;
  for (const entry of map ?? []) {
    for (const prefix of [entry.physical, entry.snapshot]) {
      if (!prefix) continue;
      const rest = restUnder(p, prefix);
      if (rest !== null && (!best || prefix.length > best.prefix.length)) best = { prefix, rest, entry };
    }
  }
  return best ? best.entry.logical.replace(/\\/g, "/") + best.rest : p;
}

export function headFor(map, physicalToplevel) {
  return map?.find((e) => e.physical === physicalToplevel)?.head ?? null;
}

export function snapshotCwd(map, physicalCwd) {
  const match = longestPhysical(map, physicalCwd);
  return match?.entry.snapshot ? match.entry.snapshot + match.rest : null;
}

// Tells a WSL leaf how to read the Windows paths its prompt names; empty when there is no map.
export function pathPreamble(map) {
  if (!map?.length) return "";
  const lines = map.map((e) => `A Windows path under ${e.logical} in this prompt means the same relative path inside your current repository checkout.`);
  return `This leaf runs on Linux. ${lines.join("\n")}\n\n`;
}
