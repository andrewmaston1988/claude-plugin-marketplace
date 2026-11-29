import { readFileSync, existsSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { isSwarmPlugin } from "./leaf-plugins.mjs";

const DEFAULTS_PATH = fileURLToPath(new URL("../config.default.json", import.meta.url));

// The engine CLI every printed command names, pasteable from any shell.
export const enginePath = () => fileURLToPath(new URL("../scripts/swarm.mjs", import.meta.url));

// The runs-dir key for a repo toplevel: every path separator and the drive colon become "-".
export const runsKeyFor = (toplevel) => String(toplevel).replace(/[\\/:]/g, "-");

// ~/.swarm — overridable via SWARM_HOME so tests never touch the real home dir.
export function swarmHome(env = process.env) {
  return env.SWARM_HOME || join(homedir(), ".swarm");
}

// Shipped leaf timeout: one hour of headroom. The single code-facing source;
// config.default.json mirrors it and config.test.mjs pins them together so the
// fallback sites (which import this) can never drift from the user-facing value.
export const DEFAULT_TIMEOUT_MS = 3_600_000;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const KNOWN_PROJECT_HOOK_KEYS = new Set(["preToolUse"]);
const PROJECTS_EXAMPLE = '"projects": [{"name": "myrepo", "hooks": {"preToolUse": "cmd"}}]';
const PROJECT_MCP_EXAMPLE = '{"name": "rts-mobile", "mcp": {"on": ["blender"]}}';
const PROJECT_PLUGINS_EXAMPLE = '{"name": "rts-mobile", "plugins": {"on": ["superpowers@claude-plugins-official"]}}';
const PLUGINS_OFF_EXAMPLE = '"plugins": {"off": ["superpowers@claude-plugins-official"]}';

// Each entry: name (required, non-empty, unique) + hooks, mcp and/or plugins. `hooks` is
// reserved for later hook events, so an unknown key there is a hard error naming
// the known ones. `mcp.on` names the servers this repo's leaves get back.
function validateProjects(projects) {
  if (!Array.isArray(projects)) {
    throw new Error(`projects must be an array — e.g. ${PROJECTS_EXAMPLE} in ~/.swarm/config.json`);
  }
  const seen = new Set();
  projects.forEach((p, i) => {
    if (!isPlainObject(p) || typeof p.name !== "string" || !p.name) {
      throw new Error(`projects[${i}].name must be a non-empty string — e.g. ${PROJECTS_EXAMPLE}`);
    }
    if (seen.has(p.name)) {
      throw new Error(`projects[${i}].name '${p.name}' is a duplicate — project names must be unique`);
    }
    seen.add(p.name);
    if (p.hooks === undefined && p.mcp === undefined && p.plugins === undefined) {
      throw new Error(`projects[${i}] '${p.name}' sets neither hooks, mcp nor plugins — e.g. ${PROJECT_MCP_EXAMPLE} in ~/.swarm/config.json`);
    }
    if (p.hooks !== undefined) {
      if (!isPlainObject(p.hooks)) {
        throw new Error(`projects[${i}].hooks must be an object — e.g. ${PROJECTS_EXAMPLE}`);
      }
      for (const k of Object.keys(p.hooks)) {
        if (!KNOWN_PROJECT_HOOK_KEYS.has(k)) {
          throw new Error(`projects[${i}].hooks has unknown key '${k}' — known keys: ${[...KNOWN_PROJECT_HOOK_KEYS].join(", ")}`);
        }
      }
      if (p.hooks.preToolUse !== undefined && typeof p.hooks.preToolUse !== "string") {
        throw new Error(`projects[${i}].hooks.preToolUse must be a command string — e.g. ${PROJECTS_EXAMPLE}`);
      }
    }
    if (p.mcp !== undefined) {
      if (!isPlainObject(p.mcp)) {
        throw new Error(`projects[${i}].mcp must be an object — e.g. ${PROJECT_MCP_EXAMPLE}`);
      }
      for (const k of Object.keys(p.mcp)) {
        if (k !== "on") {
          throw new Error(`projects[${i}].mcp has unknown key '${k}' — known keys: on — e.g. ${PROJECT_MCP_EXAMPLE}`);
        }
      }
      if (p.mcp.on !== undefined && (!Array.isArray(p.mcp.on) || p.mcp.on.some((s) => typeof s !== "string" || !s))) {
        throw new Error(`projects[${i}].mcp.on must be an array of non-empty server names — e.g. ${PROJECT_MCP_EXAMPLE}`);
      }
    }
    if (p.plugins !== undefined) validatePluginNames(p.plugins, "on", `projects[${i}].plugins`, PROJECT_PLUGINS_EXAMPLE);
  });
}

// `plugins` is `{off: [ids]}` on the machine and `{on: [ids]}` on a project: one object
// with one known key holding plugin ids (`<name>@<marketplace>`).
function validatePluginNames(value, key, path, example, where = "") {
  if (!isPlainObject(value)) {
    throw new Error(`${path}${where} must be an object — e.g. ${example}`);
  }
  for (const k of Object.keys(value)) {
    if (k !== key) throw new Error(`${path}${where} has unknown key '${k}' — known keys: ${key} — e.g. ${example}`);
  }
  if (value[key] !== undefined && (!Array.isArray(value[key]) || value[key].some((s) => typeof s !== "string" || !s))) {
    throw new Error(`${path}.${key}${where} must be an array of non-empty plugin ids — e.g. ${example}`);
  }
  const swarmId = (value[key] || []).find(isSwarmPlugin);
  if (swarmId) {
    throw new Error(`${path}.${key}${where} names '${swarmId}' — swarm's own plugin carries the leaf guard hooks (they key off SWARM_LEAF), so it cannot be listed — e.g. ${example}`);
  }
}

// The machine-wide off list: servers every leaf skips unless a repo or a task
// turns one back on. Absent (or an empty `off`) means every server is on.
function validateMcp(value, path) {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    throw new Error(`mcp in ${path} must be an object — e.g. "mcp": {"off": ["blender"]}`);
  }
  for (const k of Object.keys(value)) {
    if (k !== "off") {
      throw new Error(`mcp in ${path} has unknown key '${k}' — known keys: off — e.g. "mcp": {"off": ["blender"]}`);
    }
  }
  if (value.off !== undefined && (!Array.isArray(value.off) || value.off.some((s) => typeof s !== "string" || !s))) {
    throw new Error(`mcp.off in ${path} must be an array of non-empty server names — e.g. "mcp": {"off": ["blender", "plugin:slack-bridge:slack-bridge-remote"]}`);
  }
}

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

// A windows drive spelling is absolute even off win32 — configs move between hosts, and
// path.isAbsolute reads "C:/code" as relative on POSIX.
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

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

// Every check a config must pass, in one place: loadConfig runs it on the merged
// view, initConfig on the object it is about to write. The valve/minFreeMemMb
// ordering below is the one an extraction keeps dropping.
function validateConfig(cfg, configPath) {
  validateProviderConfig(cfg);
  validateTreeRoot(cfg);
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

function writeAtomic(path, obj) {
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
