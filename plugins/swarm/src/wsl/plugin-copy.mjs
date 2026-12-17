// The distro-side copy of the plugin, one directory per version, written once and reused.
// A created copy starts the in-distro Linux fetch detached; until that fetch publishes an
// executable `bin/swarm` the copy is pending and every reader routes it through one retry.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchStateDir } from "../config.mjs";
import { listCommandLines } from "../process-listing.mjs";
import { FETCH_LIMITS_ERROR, FETCH_LOCK_INIT_S, lockHasLiveOwner } from "./plugin-copy-lock.mjs";
import { SKIPPED, generated, pluginIdentity, stateSubtree } from "./plugin-copy-identity.mjs";
import { SERVICE_SHIM, SERVICE_UNIT_REL, isServiceEntry, trimSep } from "./paths.mjs";

export const MARKER = ".swarm-copy-complete";
export const PENDING_MARKER = ".swarm-copy-pending";
export const AGY_PENDING = ".swarm-agy-pending";
// The latest spawn failure, overwritten in place: a detached starter that never runs has no
// fetcher to trim fetch.log, so the failure cannot be an appended log line.
export const SPAWN_ERROR = "spawn-error.json";
// This plugin's own root, and where the distro keeps its copies of it, home-relative.
export const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PLUGIN_COPY_ROOT = "~/.swarm/plugin";
// Where `agy plugin install` vendors the copy. It copies the directory, marker included, so the
// record there names the version agy's hooks run from.
export const AGY_PLUGIN_DIR = "~/.gemini/config/plugins/swarm";
const PLAIN_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const RETRY_BACKOFF_S = 60;

export { pluginIdentity } from "./plugin-copy-identity.mjs";

const statFile = (file) => statSync(file, { throwIfNoEntry: false });
const isFile = (file) => statFile(file)?.isFile() === true;

// A file is executable when its mode carries an execute bit; Windows has no meaningful mode (the
// distro's own check is `test -x`), so existence is its signal.
function executable(file) {
  const st = statFile(file);
  return st?.isFile() === true && (process.platform === "win32" || (st.mode & 0o111) !== 0);
}

const copyBase = (root) => (root.startsWith("~") ? join(homedir(), root.slice(1)) : root);
const SYNCED = ".synced.json";
const IN_PROGRESS = (name) => name.includes(".tmp-");
const epochSeconds = () => Math.floor(Date.now() / 1000);

function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  const temp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, file);
}

const readSynced = (base) => readJson(join(base, SYNCED), {});

// Complete is a regular marker file AND an executable launcher: the marker alone never vouches
// for a binary, and a copy carrying both markers is complete because this is tested first.
export function isCompleteCopy(copy) {
  return isFile(join(copy, MARKER)) && executable(join(copy, "bin", "swarm"));
}

// The distro-side spelling of isCompleteCopy, for the readers that run in the distro. `copy` is a
// shell word or variable reference the caller has quoted.
export const completeCopyTest = (copy) => `[ -f ${copy}/${MARKER} ] && [ -x ${copy}/bin/swarm ]`;

const hasAnyMarker = (copy) => isFile(join(copy, MARKER)) || isFile(join(copy, PENDING_MARKER));

function pendingRecord(copy, attempt) {
  const { stateRoot, key, fetchDir } = fetchStateDir(copy);
  return { attempt, stateRoot, fetchDir, key };
}

// The one-object contract the default starter and the test stubs share.
function fetchArgs(copy, identity, record, nodePath) {
  const { stateRoot, fetchDir, key } = record;
  return {
    fetchDir, stateRoot, copy, identity, nodePath,
    manifest: join(copy, "bin", "release.json"),
    publishPrimary: join(copy, "bin", "swarm"),
    publishFallback: join(stateRoot, "bin", key, "swarm"),
  };
}

/**
 * The default starter: the absolute `<copy>/bin/fetch-binary.sh` built from the copy path (never
 * resolved against the caller's cwd), detached with all streams closed so the install-time
 * `spawnSync` returns while the download still runs.
 */
export function startDistroFetch({ fetchDir, stateRoot, manifest, publishPrimary, publishFallback, copy, identity, nodePath }) {
  const script = join(copy, "bin", "fetch-binary.sh");
  const args = [fetchDir, stateRoot, manifest, publishPrimary, publishFallback, copy, identity, nodePath];
  const child = spawn(script, args, { detached: true, stdio: "ignore", windowsHide: true });
  // A detached child surfaces a missing or unexecutable script as an async error. Keep the latest
  // failure in one overwritten record (the doctor reads it) so repeated failures cannot grow an
  // untrimmed fetch.log: the fetcher that would trim it never started.
  child.on("error", (error) => {
    try {
      mkdirSync(fetchDir, { recursive: true });
      writeFileSync(join(fetchDir, SPAWN_ERROR), JSON.stringify({
        attemptedAt: epochSeconds(), stateRoot, fetchDir, outcome: "failed",
        error: `fetch-spawn-failed: ${error?.code ?? error?.message ?? error}`, script,
      }));
    } catch {
      // The pending stamp still records the failed attempt; nothing more can be written.
    }
  });
  child.unref();
  return child;
}

// The launcher landed: the marker is written before the pending stamp is removed, so a crash
// between the two leaves a copy every reader still treats as complete.
function finalizeCopy(copy, identity) {
  if (!executable(join(copy, "bin", "swarm"))) return false;
  writeFileSync(join(copy, MARKER), `${identity}\n`);
  rmSync(join(copy, PENDING_MARKER), { force: true });
  return true;
}

function ensurePendingRecord(copy, attempt) {
  const record = pendingRecord(copy, attempt);
  writeJsonAtomic(join(copy, PENDING_MARKER), record);
  return record;
}

// One pending hit: untouched inside the per-identity backoff, then exactly one caller per 60 s
// bucket claims the retry and hands the recorded `<fetch-dir>` to the seam. A terminal
// unsupported-platform record suppresses both the spawn and the rewrite.
function retryPending(copy, identity, opts, base) {
  const file = join(copy, PENDING_MARKER);
  let record = readJson(file);
  if (!record || typeof record !== "object" || !record.fetchDir || !record.stateRoot || !record.key) {
    // Keep every recorded value; fill only what an older or truncated stamp lacks.
    const derived = pendingRecord(copy, 0);
    record = {
      attempt: record?.attempt ?? derived.attempt,
      stateRoot: record?.stateRoot || derived.stateRoot,
      key: record?.key || derived.key,
      fetchDir: record?.fetchDir || derived.fetchDir,
    };
    writeJsonAtomic(file, record);
  }
  if (existsSync(join(record.fetchDir, "unsupported.json"))) return copy;
  const now = epochSeconds();
  if (now - (Number(record.attempt) || 0) < RETRY_BACKOFF_S) return copy;

  mkdirSync(join(record.fetchDir, "spawn"), { recursive: true });
  try {
    mkdirSync(join(record.fetchDir, "spawn", String(Math.floor(now / RETRY_BACKOFF_S))));
  } catch (error) {
    if (error.code === "EEXIST") return copy;
    throw error;
  }
  const updated = { ...record, attempt: now };
  writeJsonAtomic(file, updated);
  const start = opts._startFetch ?? startDistroFetch;
  start(fetchArgs(copy, identity, updated, opts.nodePath ?? process.execPath));
  if (finalizeCopy(copy, identity)) pruneCopies(base, copy);
  return copy;
}

// Every reuse site comes here before any `cpSync`: complete is returned, a pending or
// marker-bearing copy is routed through the shared retry, anything else is re-copied.
function reconcileExisting(copy, identity, opts, base) {
  if (!existsSync(copy)) return { done: false };
  if (isCompleteCopy(copy)) return { done: true, copy };
  if (!hasAnyMarker(copy)) return { done: false };
  // A marked copy whose launcher disappeared is pending, not complete: rewrite its record and
  // enter the same retry without re-copying the tree.
  if (!existsSync(join(copy, PENDING_MARKER))) ensurePendingRecord(copy, 0);
  return { done: true, copy: retryPending(copy, identity, opts, base) };
}

function startNewCopy(copy, identity, opts, base) {
  const record = ensurePendingRecord(copy, epochSeconds());
  // The request is written before the spawn so a fast fetch cannot outrun it.
  if (opts.agy) writeJsonAtomic(join(copy, AGY_PENDING), { identity, copy });
  const start = opts._startFetch ?? startDistroFetch;
  start(fetchArgs(copy, identity, record, opts.nodePath ?? process.execPath));
  finalizeCopy(copy, identity);
  // Every publish — complete or still pending — bounds the retained copies.
  pruneCopies(base, copy);
}

/**
 * The copy of `src` for `requested`, which the caller sent when `src` was last synced. A matching
 * complete copy is reused without reading `src`; a pending copy is retried; any other identity
 * re-syncs.
 */
export function syncPluginCopy(src, requested, root, opts = {}) {
  const base = copyBase(root);
  const last = readSynced(base)[src];
  if (typeof requested === "string" && last?.requested === requested && PLAIN_VERSION.test(last.identity ?? "")) {
    const reused = reconcileExisting(join(base, last.identity), last.identity, opts, base);
    if (reused.done) return reused.copy;
  }
  const identity = pluginIdentity(src);
  const copy = ensurePluginCopy(src, identity, root, opts);
  if (typeof requested !== "string") return copy;
  // A concurrent sync may win the rename; its record is as good as this one.
  const temp = join(base, `${SYNCED}.tmp-${randomBytes(4).toString("hex")}`);
  writeFileSync(temp, JSON.stringify({ ...readSynced(base), [src]: { requested, identity } }));
  renameSync(temp, join(base, SYNCED));
  return copy;
}

export function ensurePluginCopy(src, version, root, opts = {}) {
  const base = copyBase(root);
  const rel = relative(resolve(base), resolve(base, version));
  if (!PLAIN_VERSION.test(version) || rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`swarm: plugin version ${JSON.stringify(version)} — the plugin version must be a plain version string`);
  }
  const copy = join(base, version);
  const existing = reconcileExisting(copy, version, opts, base);
  if (existing.done) return existing.copy;

  mkdirSync(base, { recursive: true });
  const temp = `${copy}.tmp-${randomBytes(4).toString("hex")}`;
  const stateRel = stateSubtree(src);
  try {
    cpSync(src, temp, {
      recursive: true,
      filter: (source) => {
        const path = relative(resolve(src), resolve(source)).split(sep).join("/");
        if (!path || path === ".") return true;
        if (path.split("/").some((part) => SKIPPED.has(part))) return false;
        return !generated(path, stateRel);
      },
    });
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  try {
    renameSync(temp, copy);
  } catch (error) {
    if (!existsSync(copy)) {
      rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    // A concurrent sync won the rename: reuse its copy, or replace a still-markerless tree.
    const winner = reconcileExisting(copy, version, opts, base);
    if (winner.done) {
      rmSync(temp, { recursive: true, force: true });
      return winner.copy;
    }
    rmSync(copy, { recursive: true, force: true });
    renameSync(temp, copy);
  }
  startNewCopy(copy, version, opts, base);
  return copy;
}

// Pruning keeps the new copy, the installed-unit and shim copies, the `.synced.json` identity, the
// running copy, every copy a live process is running, the newest previous complete copy and the
// newest pending copy. An older pending copy survives only while its recorded fetch lock has a
// live owner; a dead owner's lock never protects a superseded tree.

// Expands `$HOME` and `~`, normalizes separators and strips a trailing separator.
const expandPath = (value) => value.replace(/^\$HOME(?=\/)/, homedir()).replace(/^~(?=\/)/, homedir()).replace(/\\/g, "/");

// The words of a unit, shim or Windows command line: double-quoted (with `\` escapes), single-quoted, or bare.
export function shellWords(text) {
  const words = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(text))) {
    if (m[1] !== undefined) words.push(m[1].replace(/\\(.)/g, "$1").replace(/%%/g, "%"));
    else words.push(m[2] ?? m[3]);
  }
  return words;
}

// A copy path named by a token, when the token is one of the two entry points and sits under
// `root`; the first path component is the identity.
function copyFromWord(word, root) {
  const path = trimSep(expandPath(word));
  if (!isServiceEntry(path)) return null;
  if (path !== root && !path.startsWith(`${root}/`)) return null;
  const identity = path.slice(root.length + 1).split("/")[0];
  return PLAIN_VERSION.test(identity) ? identity : null;
}

// The copies a unit's `ExecStart` and the shim's `exec` name. `null` when a present file yields no
// copy under this root: the prune is aborted rather than guessed.
function installedCopies(base) {
  const root = trimSep(expandPath(base));
  const found = [];
  const files = [join(homedir(), SERVICE_UNIT_REL), join(homedir(), SERVICE_SHIM)];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const identity = shellWords(text).map((word) => copyFromWord(word, root)).find(Boolean);
    if (!identity) return null;
    found.push(join(base, identity));
  }
  return found;
}

// Every copy under `base` that a live process runs a service entry point from. Windows has no
// `/proc` to read, so one CIM listing of the command lines answers the same question there; the
// shared `shellWords` splitter handles quoted paths carrying spaces as well as bare tokens.
function windowsLiveCopies(base, root) {
  const copies = new Set();
  const listing = listCommandLines();
  if (listing.error) return copies;
  const prefix = root.toLowerCase();
  for (const line of listing.lines.values()) {
    for (const path of shellWords(line.replace(/\\/g, "/"))) {
      if (!isServiceEntry(path) || !path.toLowerCase().startsWith(prefix)) continue;
      const identity = path.slice(root.length).split("/")[0];
      if (PLAIN_VERSION.test(identity)) copies.add(join(base, identity));
    }
  }
  return copies;
}

function liveCopies(base) {
  const root = `${trimSep(expandPath(base))}/`;
  if (process.platform === "win32") return windowsLiveCopies(base, root);
  const copies = new Set();
  let pids;
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return copies;
  }
  for (const pid of pids) {
    let args;
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    } catch {
      continue;
    }
    for (const arg of args) {
      const path = arg.replace(/\\/g, "/");
      if (!path.startsWith(root) || !isServiceEntry(path)) continue;
      const identity = path.slice(root.length).split("/")[0];
      if (PLAIN_VERSION.test(identity)) copies.add(join(base, identity));
    }
  }
  return copies;
}

// An explicit attempt (including 0, a degraded copy's "retry immediately") is the retry clock; only
// a stamp with no readable record falls back to the directory's mtime.
function pendingStamp(copy) {
  const record = readJson(join(copy, PENDING_MARKER));
  const attempt = Number(record?.attempt);
  if (record && Number.isFinite(attempt)) return attempt;
  return (statSync(copy, { throwIfNoEntry: false })?.mtimeMs ?? 0) / 1000;
}

// Coarse filesystem mtimes tie when copies land in the same tick; the name then breaks the tie so
// "newest" is deterministic (later identities sort after earlier ones). A concurrent prune can
// remove an entry between the listing and the sort, so a vanished copy is an absent, not a throw.
const statOf = (path) => statSync(path, { throwIfNoEntry: false });
export const newestFirst = (a, b) => (statOf(b)?.mtimeMs ?? -Infinity) - (statOf(a)?.mtimeMs ?? -Infinity)
  || (statOf(b)?.birthtimeMs ?? -Infinity) - (statOf(a)?.birthtimeMs ?? -Infinity)
  || (a < b ? 1 : a > b ? -1 : 0);
export const newestPendingFirst = (a, b) => pendingStamp(b) - pendingStamp(a) || (a < b ? 1 : a > b ? -1 : 0);

// Windows path comparison is case-insensitive, and a live process's command line can spell a
// copy's directory in a different case than the directory listing does.
const resolvedKey = (path) => {
  const full = resolve(path);
  return process.platform === "win32" ? full.toLowerCase() : full;
};

export function pruneCopies(base, keepCopy) {
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return;
  }
  const installed = installedCopies(base);
  if (installed === null) return;

  const keep = new Set([keepCopy, ...installed].map(resolvedKey));
  // The copy this process runs from, when it sits inside the copy root.
  if (resolvedKey(dirname(resolve(PLUGIN_DIR))) === resolvedKey(base)) keep.add(resolvedKey(PLUGIN_DIR));
  for (const value of Object.values(readSynced(base))) {
    if (value && typeof value.identity === "string" && PLAIN_VERSION.test(value.identity)) keep.add(resolvedKey(join(base, value.identity)));
  }

  const complete = [];
  const pending = [];
  const temps = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = join(base, entry.name);
    if (IN_PROGRESS(entry.name)) temps.push(full);
    else if (isCompleteCopy(full)) complete.push(full);
    else if (hasAnyMarker(full)) pending.push(full);
  }
  const previous = complete.filter((copy) => resolvedKey(copy) !== resolvedKey(keepCopy)).sort(newestFirst)[0];
  if (previous) keep.add(resolvedKey(previous));
  const newestPending = pending.sort(newestPendingFirst)[0];
  if (newestPending) keep.add(resolvedKey(newestPending));

  // Only a copy outside every keep source would be deleted, so only then is the live process
  // list worth reading: the POSIX scan is cheap, the Windows CIM listing is not.
  const candidates = [...complete, ...pending].filter((copy) => !keep.has(resolvedKey(copy)));
  if (candidates.length) for (const copy of liveCopies(base)) keep.add(resolvedKey(copy));

  for (const copy of complete) if (!keep.has(resolvedKey(copy))) rmSync(copy, { recursive: true, force: true });
  for (const copy of pending) {
    if (keep.has(resolvedKey(copy))) continue;
    const record = readJson(join(copy, PENDING_MARKER));
    if (record?.fetchDir && lockHasLiveOwner(join(record.fetchDir, "lock"))) continue;
    // The spawn runs before the fetcher can create its lock. Inside the lock-initialization
    // window an absent lock does not mean no fetch, so a just-started copy still survives.
    // Without the shared timing that window cannot be dated, and the copy is preserved.
    const attempt = Number(record?.attempt);
    if (record?.fetchDir && (FETCH_LIMITS_ERROR || (Number.isFinite(attempt) && epochSeconds() - attempt < FETCH_LOCK_INIT_S))) continue;
    rmSync(copy, { recursive: true, force: true });
  }
  for (const temp of temps) {
    try {
      if (Date.now() - statSync(temp).mtimeMs > 3_600_000) rmSync(temp, { recursive: true, force: true });
    } catch {
      /* raced with a copy in flight */
    }
  }
}
