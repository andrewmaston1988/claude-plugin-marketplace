import { readFileSync, existsSync, writeFileSync, renameSync, mkdirSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname, isAbsolute, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { PLUGINS_OFF_EXAMPLE, isPlainObject, validateMcp, validatePluginNames, validateProjects } from "./config-leaf-checks.mjs";

const DEFAULTS_PATH = fileURLToPath(new URL("../config.default.json", import.meta.url));

// The engine CLI every printed command names, pasteable from any shell.
export const enginePath = () => fileURLToPath(new URL("../scripts/swarm.mjs", import.meta.url));

// The runs-dir key for a repo toplevel: every path separator and the drive colon become "-".
export const runsKeyFor = (toplevel) => String(toplevel).replace(/[\\/:]/g, "-");

// The plugin root (plugins/swarm), used as the base for a relative SWARM_HOME.
const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// A windows drive spelling is absolute even off win32 — configs move between hosts, and
// path.isAbsolute reads "C:/code" as relative on POSIX.
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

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

// Shipped leaf timeout: one hour of headroom. The single code-facing source;
// config.default.json mirrors it and config.test.mjs pins them together so the
// fallback sites (which import this) can never drift from the user-facing value.
export const DEFAULT_TIMEOUT_MS = 3_600_000;

// minFreeMemMb (spawn floor) and valveFreeMemMb (kill-newest-running valve) are
// both hard-error, not silent-fallback: a malformed value would arm/disarm
// memory protection without the user noticing. 0 is a valid value (disables
// that gate) — only non-integers and negatives are refused.
function validateMemFloor(cfg, key) {
  const v = cfg[key];
  if (!Number.isInteger(v) || v < 0) {
    throw new Error(`${key} must be a non-negative integer (MB) — e.g. "${key}": 2048 in ~/.swarm/config.json; 0 disables it`);
  }
}

// Deep merge: override wins; objects merge recursively; arrays and scalars replace.
export function deepMerge(base, override) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function normalizeConfigInput(input) {
  if (!isPlainObject(input)) throw new Error("swarm config must be an object");
  const user = input;
  for (const key of ["providers", "provider", "codex"]) {
    if (Object.hasOwn(user, key) && !isPlainObject(user[key])) {
      throw new Error(`${key} must be an object`);
    }
  }
  const normalized = {};
  for (const [key, value] of Object.entries(user)) {
    if (key !== "provider" && key !== "codex" && key !== "providers") normalized[key] = value;
  }
  const canonical = isPlainObject(user.providers) ? user.providers : {};
  normalized.providers = { ...canonical };
  if (isPlainObject(user.provider)) {
    normalized.providers.ollama = deepMerge(user.provider, canonical.ollama || {});
  }
  if (isPlainObject(user.codex)) {
    normalized.providers.codex = deepMerge(user.codex, canonical.codex || {});
  }
  return normalized;
}

// Legacy key -> the canonical path normalizeConfigInput folds it into. The one place
// the mapping lives: the fold targets it, the deprecation warning names it, and
// initConfig reports the migration through it.
export const LEGACY_KEY_TO_CANONICAL = {
  provider: "providers.ollama",
  codex: "providers.codex",
};

// The legacy keys actually present, in a fixed order so the warnings and the printed
// mapping are stable. Single source for both, and for initConfig's `migrated` flag.
function legacyKeys(input) {
  return Object.keys(LEGACY_KEY_TO_CANONICAL).filter((k) => isPlainObject(input?.[k]));
}

function legacyConfigWarnings(input) {
  return legacyKeys(input).map((k) => `swarm config key '${k}' is deprecated; move it to '${LEGACY_KEY_TO_CANONICAL[k]}'`);
}

// Both levels take the same shape. An empty array is valid and means "deny everything"
// — a deliberate denial, not the absence of configuration, so `undefined` is left alone.
// A relative entry is refused: it resolves against whatever cwd the launcher happened to
// have, so one config would gate a different directory per invocation.
function validateAllowedRoots(value, label) {
  if (value !== undefined && (!Array.isArray(value) || value.some((root) => typeof root !== "string" || !root))) {
    throw new Error(`${label} must be an array of non-empty path strings`);
  }
  for (const root of value || []) {
    if (!isAbsolute(root) && !WINDOWS_DRIVE.test(root)) {
      throw new Error(`${label} entries must be absolute paths — e.g. "C:/code" or "/home/you/code" instead of '${root}'`);
    }
  }
}

function validateModelDenylist(value, path) {
  if (value !== undefined && (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry))) {
    throw new Error(`modelDenylist in ${path} must be an array of non-empty strings`);
  }
}

function validateProviderConfig(cfg) {
  if (!isPlainObject(cfg.providers)) throw new Error('providers must be an object — e.g. "providers": {"codex": {"enabled": false}}');
  // Top level is the default every provider inherits; a provider entry narrows it.
  validateAllowedRoots(cfg.allowedRoots, "allowedRoots");
  for (const [id, provider] of Object.entries(cfg.providers)) {
    if (!isPlainObject(provider)) throw new Error(`providers.${id} must be an object`);
    if (typeof provider.enabled !== "boolean") throw new Error(`providers.${id}.enabled must be true or false`);
    validateAllowedRoots(provider.allowedRoots, `providers.${id}.allowedRoots`);
  }
}

// treeRoot moves every leaf tree out of the run dir. null is the documented
// "default" (<swarmHome>/worktrees) — the shipped file is shared by every machine,
// so it cannot carry a real path. A relative value is refused for the same reason
// allowedRoots are: it would resolve against whatever cwd launched swarm, and one
// config would put trees somewhere different per invocation.
function validateTreeRoot(cfg) {
  const v = cfg.treeRoot;
  if (v === null || v === undefined) return;
  if (typeof v !== "string" || !v || (!isAbsolute(v) && !WINDOWS_DRIVE.test(v))) {
    throw new Error(`treeRoot must be null (the default, <swarmHome>/worktrees) or an absolute path — e.g. "C:/swarm-trees" or "/mnt/d/swarm-trees" instead of '${v}'`);
  }
}

// reclaimDirs names the git-ignored build dirs the engine removes from trees a run
// keeps — at run end and again from `swarm prune`. A basename list, never paths or
// globs: a name cannot reach outside its tree, and one entry covers every depth
// (`packages/*/node_modules`). [] is the documented off switch.
const RECLAIM_DIRS_EXAMPLE = '"reclaimDirs": ["target", "node_modules"]';

function validateReclaimDirs(cfg) {
  const v = cfg.reclaimDirs;
  if (v === undefined) return;
  if (!Array.isArray(v)) {
    throw new Error(`reclaimDirs must be an array of directory names — e.g. ${RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json; [] turns reclaim off`);
  }
  v.forEach((entry, i) => {
    if (typeof entry !== "string" || !entry) {
      throw new Error(`reclaimDirs[${i}] must be a non-empty directory name — e.g. ${RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json; [] turns reclaim off`);
    }
    if (entry.includes("/") || entry.includes("\\")) {
      throw new Error(`reclaimDirs[${i}] '${entry}' must be a bare directory name, not a path — e.g. ${RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json`);
    }
    if (entry === "." || entry === ".." || entry === ".git") {
      throw new Error(`reclaimDirs[${i}] '${entry}' is refused — '.' and '..' would escape the tree and '.git' holds the worktree's link — name a build dir instead, e.g. ${RECLAIM_DIRS_EXAMPLE} in ~/.swarm/config.json`);
    }
  });
}

const WSL_EXAMPLE = '"wsl": {"distro": "my-distro"}';
// Each override is checked by the validator that already owns that key. notifyCmd and
// claudePath have none, so they get the minimal shape check here.
const WSL_OVERRIDE_CHECKS = {
  projects: (v) => validateProjects(v),
  mcp: (v, path) => validateMcp(v, path),
  notifyCmd: (v) => {
    if (v !== null && (typeof v !== "string" || !v)) throw new Error("must be null or a non-empty command string");
  },
  claudePath: (v) => {
    if (typeof v !== "string" || !v) throw new Error("must be a non-empty command string");
  },
};

const WSL_KEYS = ["distro", "port", "cloneRoot", "treeRoot", "overrides"];

// The WSL block. null is WSL mode off (the shipped value). allowedRoots is not overridable:
// governance stays one list.
function validateWsl(wsl, configPath) {
  if (wsl === null || wsl === undefined) return;
  if (!isPlainObject(wsl)) throw new Error(`wsl must be an object or null — e.g. ${WSL_EXAMPLE} in ~/.swarm/config.json`);
  for (const key of Object.keys(wsl)) {
    if (!WSL_KEYS.includes(key)) throw new Error(`wsl has unknown key '${key}' — known keys: ${WSL_KEYS.join(", ")} — e.g. ${WSL_EXAMPLE}`);
  }
  if (typeof wsl.distro !== "string" || !wsl.distro) throw new Error(`wsl.distro must be a non-empty string — e.g. ${WSL_EXAMPLE} in ~/.swarm/config.json`);
  if (wsl.port !== undefined && (!Number.isInteger(wsl.port) || wsl.port < 1024 || wsl.port > 65535)) {
    throw new Error('wsl.port must be an integer from 1024 to 65535 — e.g. "wsl": {"distro": "my-distro", "port": 7332}');
  }
  for (const key of ["cloneRoot", "treeRoot"]) {
    if (wsl[key] !== undefined && (typeof wsl[key] !== "string" || !/^(\/|~\/)/.test(wsl[key]))) {
      throw new Error(`wsl.${key} must start with "/" or "~/" — e.g. "wsl": {"distro": "my-distro", "${key}": "~/code"}`);
    }
  }
  if (wsl.overrides === undefined) return;
  if (!isPlainObject(wsl.overrides)) throw new Error('wsl.overrides must be an object — e.g. "wsl": {"distro": "my-distro", "overrides": {"notifyCmd": null}}');
  for (const [key, value] of Object.entries(wsl.overrides)) {
    if (!Object.hasOwn(WSL_OVERRIDE_CHECKS, key)) {
      throw new Error(`wsl.overrides has unknown key '${key}' — known keys: ${Object.keys(WSL_OVERRIDE_CHECKS).join(", ")}`);
    }
    try {
      WSL_OVERRIDE_CHECKS[key](value, configPath);
    } catch (e) {
      throw new Error(`wsl.overrides.${key}: ${e.message}`);
    }
  }
}

export function wslSettings(cfg) {
  const w = cfg.wsl;
  if (w === null || w === undefined) return null;
  return {
    distro: w.distro,
    port: w.port ?? 7332,
    cloneRoot: w.cloneRoot ?? "~/code",
    treeRoot: w.treeRoot ?? "~/.swarm/worktrees",
    overrides: w.overrides ?? {},
  };
}

// Every check a config must pass, in one place: loadConfig runs it on the merged
// view, initConfig on the object it is about to write. The valve/minFreeMemMb
// ordering below is the one an extraction keeps dropping.
function validateConfig(cfg, configPath) {
  validateProviderConfig(cfg);
  validateTreeRoot(cfg);
  validateReclaimDirs(cfg);
  validateWsl(cfg.wsl, configPath);
  validateModelDenylist(cfg.modelDenylist, configPath);
  if (typeof cfg.disable1mContext !== "boolean") {
    throw new Error('disable1mContext must be true or false — e.g. "disable1mContext": false in ~/.swarm/config.json gives every Claude leaf the 1M window');
  }
  if (cfg.display?.money !== undefined && typeof cfg.display.money !== "boolean") {
    throw new Error('display.money must be true or false — e.g. "display": {"money": true} in ~/.swarm/config.json shows dollar figures beside the work tokens; leave it out to show none');
  }
  validateProjects(cfg.projects);
  validateMcp(cfg.mcp, configPath);
  if (cfg.plugins !== undefined) validatePluginNames(cfg.plugins, "off", "plugins", PLUGINS_OFF_EXAMPLE, ` in ${configPath}`);
  validateMemFloor(cfg, "minFreeMemMb");
  validateMemFloor(cfg, "valveFreeMemMb");
  // minFreeMemMb: 0 is the documented "disabled" sentinel for the spawn floor —
  // the valve is then the only mechanism, so the ordering check doesn't apply.
  if (cfg.minFreeMemMb > 0 && cfg.valveFreeMemMb > cfg.minFreeMemMb) {
    throw new Error(`valveFreeMemMb (${cfg.valveFreeMemMb}) must not exceed minFreeMemMb (${cfg.minFreeMemMb}) — the valve would fire before the spawn floor ever parks a leaf; lower valveFreeMemMb or raise minFreeMemMb in ~/.swarm/config.json`);
  }
}

function addLegacyProviderView(cfg) {
  Object.defineProperty(cfg, "provider", {
    enumerable: false,
    configurable: false,
    get: () => cfg.providers.ollama,
  });
  return cfg;
}

// Merged config: config.default.json <- ~/.swarm/config.json (or explicit overridePath).
// A missing user config is fine; a malformed one is a hard error (silent fallback
// would arm/disarm the governance gate without the user noticing).
export function loadConfig(overridePath, env = process.env, { warn = (message) => process.emitWarning(message, "DeprecationWarning") } = {}) {
  const defaults = JSON.parse(readFileSync(DEFAULTS_PATH, "utf8"));
  const userPath = overridePath || join(swarmHome(env), "config.json");
  const user = existsSync(userPath) ? parseUser(userPath) : null;
  for (const warning of legacyConfigWarnings(user)) warn(warning);
  const normalized = user ? normalizeConfigInput(user) : null;
  const cfg = user ? deepMerge(defaults, normalized) : defaults;
  if (user && !getPath(normalized, "providers.claude.enabled").found) cfg.providers.claude.enabled = true;
  validateConfig(cfg, userPath);
  return addLegacyProviderView(cfg);
}

// ---- the /swarm:swarm setup surface ---------------------------------------------
// The shipped config.default.json is overwritten on every plugin update, so the
// user's own file is the only durable place for the full picture. initConfig
// materialises every shipped key there (values already set are kept). Edits are
// hand-made in that file — the /swarm:swarm setup skill walks the keys with the user.

function parseUser(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`swarm config at ${path} is not valid JSON: ${e.message}`);
  }
}

function readDefaults() {
  return JSON.parse(readFileSync(DEFAULTS_PATH, "utf8"));
}

export function writeAtomic(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + ".tmp", JSON.stringify(obj, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}

// Depth-first leaf paths of a defaults tree; objects recurse, arrays/scalars are leaves.
function leafKeys(obj, prefix = "") {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    // An empty object (e.g. leafGuards: {}) is a leaf too — recursing into it
    // yields nothing, so initConfig would never materialise the shipped key.
    if (isPlainObject(v) && Object.keys(v).length) out.push(...leafKeys(v, key)); else out.push(key);
  }
  return out;
}

function getPath(obj, key) {
  let cur = obj;
  for (const k of key.split(".")) {
    if (!isPlainObject(cur) || !(k in cur)) return { found: false };
    cur = cur[k];
  }
  return { found: true, value: cur };
}

function setPath(obj, key, value) {
  const ks = key.split(".");
  let cur = obj;
  for (const k of ks.slice(0, -1)) {
    if (!isPlainObject(cur[k])) cur[k] = {};
    cur = cur[k];
  }
  cur[ks[ks.length - 1]] = value;
}

export function userConfigPath(overridePath, env = process.env) {
  return overridePath || join(swarmHome(env), "config.json");
}

// A refusal has to name the key the operator actually wrote: they have "provider",
// not "providers.ollama", and a complaint about a path they have never seen reads as
// a swarm bug rather than a value to go and fix.
function refuseToWrite(raw, path, migrated, err) {
  const tail = "Nothing was written. Fix the value and re-run `swarm config init`.";
  // "cannot migrate" belongs to a rewrite that actually happened. A file can carry a
  // legacy key and an unrelated bad canonical one, and blaming the fold for a key it
  // never touched sends the operator looking in the wrong place.
  if (migrated) {
    for (const [legacy, canonical] of Object.entries(LEGACY_KEY_TO_CANONICAL)) {
      const prefix = `${canonical}.`;
      const at = err.message.indexOf(prefix);
      if (at < 0 || !isPlainObject(raw[legacy])) continue;
      const leaf = err.message.slice(at).match(/^[\w.$]+/)[0];
      // The legacy key being present is not enough — the fold has to have PRODUCED this
      // leaf. A file carrying both `provider` and a canonical providers.ollama.* offender
      // is refused naming `provider.*`, a key canonical wins the fold against: the
      // operator edits it, re-runs, and the same error comes back.
      if (getPath(raw, leaf).found) continue;
      return `cannot migrate ${path}: ${err.message.replace(prefix, `${legacy}.`)}\n  (it becomes ${leaf}, which swarm validates on every load)\n${tail}`;
    }
  }
  return `cannot write ${path}: ${err.message}\n${tail}`;
}

// Write every shipped key into the user file, keeping whatever is already set. An
// old-shaped file is folded to the canonical shape in the same pass, so the operator's
// file stops carrying keys swarm only tolerates.
// Returns { path, created, migrated, migratedKeys, added } — added = leaf keys filled
// in this call, migratedKeys = the legacy keys the fold rewrote.
export function initConfig(overridePath, env = process.env) {
  const path = userConfigPath(overridePath, env);
  const defaults = readDefaults();
  const created = !existsSync(path);
  const raw = created ? {} : parseUser(path);
  const migratedKeys = created ? [] : legacyKeys(raw);
  // One refusal shape for both validation steps. The leaf fill stays outside these
  // catches: a bug in it is a swarm bug, not a value the operator can go and fix.
  const refuse = (e) => new Error(refuseToWrite(raw, path, migratedKeys.length > 0, e));
  let user;
  try {
    user = normalizeConfigInput(raw);
  } catch (e) {
    throw refuse(e);
  }
  const added = [];
  for (const key of leafKeys(defaults)) {
    if (getPath(user, key).found) continue;
    if (!created && key === "providers.claude.enabled") continue;
    setPath(user, key, getPath(defaults, key).value);
    added.push(key);
  }
  // Validate AFTER the fill, immediately before the write. A sparse legacy file
  // ({"provider": {}}) sets no `enabled` of its own and is only valid once the
  // defaults supply it, so judging the fragment would refuse a file that loads fine
  // today. A write the next loadConfig rejects is worse than a refusal: the operator
  // loses the shape they understood and gains one that does not load.
  try {
    validateConfig(user, path);
  } catch (e) {
    throw refuse(e);
  }
  // Only a migration keeps a backup: the added.length path fires on every plugin
  // update that ships a key, and a backup churned that often answers nothing.
  if (migratedKeys.length) writeAtomic(path + ".bak", raw);
  if (created || migratedKeys.length || added.length) writeAtomic(path, user);
  return { path, created, migrated: migratedKeys.length > 0, migratedKeys, added };
}

// The one read-validate-write sequence for the user's config file. `mutate` gets a
// clone of the RAW file and returns the object to write; validation judges the
// defaults-merged view, since that is what the next loadConfig reads. Judging the
// raw file alone would refuse every minimal config; writing the merged view would
// bake every shipped default into the operator's file.
export function updateUserConfig(mutate, overridePath, env = process.env) {
  const path = userConfigPath(overridePath, env);
  const raw = existsSync(path) ? parseUser(path) : {};
  const next = mutate(structuredClone(raw));
  try {
    validateConfig(deepMerge(readDefaults(), normalizeConfigInput(next)), path);
  } catch (e) {
    throw new Error(refuseToWrite(raw, path, false, e));
  }
  writeAtomic(path, next);
  return { path, config: next };
}

// Set ONE key, leaving every other line as it was: `config init` is the command that
// materialises the defaults, and a verb asked to change one setting must not decide the
// rest. `changed: false` when the value was already there, so a caller can re-run safely.
export function setConfigValue(key, value, overridePath, env = process.env) {
  const path = userConfigPath(overridePath, env);
  const raw = existsSync(path) ? parseUser(path) : {};
  const before = getPath(raw, key);
  if (before.found && before.value === value) return { path, key, changed: false, previous: value };
  updateUserConfig((next) => {
    setPath(next, key, value);
    return next;
  }, path, env);
  return { path, key, changed: true, previous: before.found ? before.value : undefined };
}

// What `config init` prints, as lines. It lives here rather than in the CLI because
// every word of it — the added-key list, the legacy key names, the backup path — is
// this module's own vocabulary. The fold is silent on disk otherwise: the operator's
// file changes shape and nothing says what moved or where the previous copy went.
export function configInitReport(result) {
  const parts = [];
  if (result.added.length) parts.push(`added ${result.added.length} key${result.added.length === 1 ? "" : "s"}: ${result.added.join(", ")}`);
  if (result.migrated) parts.push("rewrote it into the canonical shape");
  const lines = [`config: ${result.path} (${result.created ? "created" : parts.length ? parts.join("; ") : "up to date"})`];
  if (result.migrated) {
    lines.push(`Migrated ${result.path} to the canonical shape:`);
    const width = Math.max(...result.migratedKeys.map((k) => JSON.stringify(k).length)) + 1;
    for (const k of result.migratedKeys) lines.push(`  ${JSON.stringify(k).padEnd(width)}-> ${JSON.stringify(LEGACY_KEY_TO_CANONICAL[k])}`);
    lines.push(`Values are unchanged; a backup of the previous file is at ${result.path}.bak`);
  }
  return lines;
}

// The standard load: whatever SWARM_CONFIG names, else the default path.
export function getConfig() {
  return loadConfig(process.env.SWARM_CONFIG);
}
