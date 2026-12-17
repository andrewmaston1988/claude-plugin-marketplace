import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

// The plugin root (plugins/swarm), used as the base for a relative SWARM_HOME.
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// A windows drive spelling with a separator — `X:/` or `X:\` — is fully qualified.
// Kept exported because config.mjs reuses it when validating treeRoot/allowedRoots.
export const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

// Path arithmetic follows the OS (captured once, as node:path does): routing tests spoof
// `process.platform` to exercise WSL/Windows code paths while the filesystem stays this
// host's, so a live read would re-resolve their POSIX SWARM_HOME beneath the plugin root.
const HOST_PLATFORM = process.platform;
// Fully qualified on the running host only: a drive form or UNC on Windows, a leading `/`
// on POSIX. Root-relative (`\state`, `/mnt/c/state`) and drive-relative (`C:sw`) values are
// not absolute — Node's isAbsolute and PowerShell's IsPathRooted accept them and then let
// the caller's current drive decide, the split this one rule exists to prevent. A UNC share
// needs server and share and either separator: the batch wrapper exports its root with `/`.
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;
const HOST_ABSOLUTE = HOST_PLATFORM === "win32" ? WINDOWS_ABSOLUTE : /^\//;

// One spelling: `/` separators, repeats collapsed, trailing separators stripped while a
// non-root component remains, so `/` and `X:/` keep theirs and joining `fetch/<key>`
// beneath a root never yields a relative path.
function normalizeStoredPath(value) {
  const slashed = String(value).replaceAll("\\", "/");
  const unc = slashed.startsWith("//") ? "//" : "";
  let out = unc + (unc ? slashed.slice(2) : slashed).replace(/\/{2,}/g, "/");
  out = out.replace(/\/+$/, "");
  if (!out) return unc || "/";
  return /^[A-Za-z]:$/.test(out) ? `${out}/` : out;
}

// Collapse `.`/`..` lexically, keeping a POSIX root, a drive prefix and a leading `//`
// UNC marker. realpath handles `..` when every component exists; when an intermediate
// does not, this is the spelling the Rust launcher's lexical_absolute produces, so the
// two implementations cannot disagree about one SWARM_HOME.
function collapseDots(value) {
  const slashed = String(value);
  const unc = slashed.startsWith("//") ? "//" : "";
  const body = unc ? slashed.slice(2) : slashed;
  const drive = /^([A-Za-z]:)(?=\/)/.exec(body);
  const rest = drive ? body.slice(2) : body;
  const absolute = rest.startsWith("/");
  const parts = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (parts.length) parts.pop(); continue; }
    parts.push(part);
  }
  return `${unc}${drive ? drive[1] : ""}${absolute ? "/" : ""}${parts.join("/")}`;
}

// Physical when this host can see it; a missing path or foreign drive form stays literal.
function physicalIfPresent(path) {
  if (HOST_PLATFORM !== "win32" && WINDOWS_DRIVE.test(path)) return path;
  try { return realpathSync.native(path); } catch { return path; }
}

// SWARM_HOME, one rule: a fully qualified value is used as given (normalized); every
// other value is anchored beneath the plugin root — never the caller's cwd — after its
// leading separator and, on Windows only, a non-qualified `X:` prefix are stripped. So
// `\state` → `<plugin-root>/state`, `/mnt/c/state` → `<plugin-root>/mnt/c/state` on
// Windows and `<plugin-root>/C:sw` for `C:sw` on POSIX.
function normalizeStateRoot(raw, pluginRoot = PLUGIN_ROOT) {
  const text = String(raw);
  if (HOST_ABSOLUTE.test(text)) return normalizeStoredPath(physicalIfPresent(collapseDots(normalizeStoredPath(text))));
  let relative = text.replaceAll("\\", "/").replace(/^\/+/, "");
  if (HOST_PLATFORM === "win32") relative = relative.replace(/^[A-Za-z]:(?!\/)/, "");
  const base = physicalIfPresent(String(pluginRoot));
  return normalizeStoredPath(physicalIfPresent(normalizeStoredPath(resolve(base, relative))));
}

// The install key is the physical install path: symlinks/junctions resolved, `/`
// separators, repeated separators collapsed, trailing separators stripped (roots keep
// theirs), Windows ASCII lowercased, UTF-8 with no BOM/newline, sha256 hex first 12.
// A path not fully qualified on the running platform is never passed to realpath.
function installKeyFor(pluginRoot) {
  const raw = HOST_ABSOLUTE.test(String(pluginRoot)) ? String(pluginRoot) : resolve(String(pluginRoot));
  let text = normalizeStoredPath(physicalIfPresent(collapseDots(normalizeStoredPath(raw))));
  if (HOST_PLATFORM === "win32") text = text.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

// ~/.swarm — overridable via SWARM_HOME so tests never touch the real home dir. A
// relative SWARM_HOME resolves against the plugin root, never the caller's cwd, and the
// result is the one absolute state root every Node consumer shares.
export function swarmHome(env = process.env) {
  return env.SWARM_HOME ? normalizeStateRoot(env.SWARM_HOME) : normalizeStoredPath(physicalIfPresent(join(homedir(), ".swarm")));
}

// The state root plus this install's key: `<state-root>`, the 12-hex install key, and
// `<state-root>/fetch/<key>` for fetch logs, locks and admission buckets. The state root
// is the normalized swarm home (the launcher's --state-dir); the fetch directory is a
// distinct child of it and is never substituted for it.
export function fetchStateDir(pluginRoot, env = process.env) {
  const stateRoot = env.SWARM_HOME ? normalizeStateRoot(env.SWARM_HOME, pluginRoot) : normalizeStoredPath(physicalIfPresent(join(homedir(), ".swarm")));
  const key = installKeyFor(pluginRoot);
  return { stateRoot, key, fetchDir: normalizeStoredPath(join(stateRoot, "fetch", key)) };
}
