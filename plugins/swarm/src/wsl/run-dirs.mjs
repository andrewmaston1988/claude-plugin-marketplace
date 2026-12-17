// Where the service keeps run dirs: on the distro's own disk, under ~/.swarm-service/runs, one dir
// per requester-spelled results dir. The requester never reads them in place; it mirrors them through
// the service's /runs endpoints (run-mirror.mjs).
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { existsSync, lstatSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { stopPath } from "../results.mjs";
import { sleepSync } from "../lock-file.mjs";
import { isWindowsPath, wslToWin } from "./paths.mjs";
import { readWslRecord, writeWslRecord } from "../wsl-record.mjs";
import { SERVICE_DIR } from "./request-repos.mjs";

export const serviceRunsRoot = () => join(homedir(), SERVICE_DIR, "runs");

const slash = (path) => path.replace(/\\/g, "/");
const SEGMENT = /^(?!\.\.?$)[^/\\\0]+$/;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 5;
const RENAME_BACKOFF_MS = 25;

/** Whether a `/`-separated path stays inside the dir it is joined to. */
export const isInsidePath = (path) => typeof path === "string" && path.split("/").every((segment) => SEGMENT.test(segment));

/** A path with separators folded, a Windows spelling translated, and trailing separators stripped. */
export const canonical = (path) => slash(wslToWin(path) ?? path).replace(/\/+$/, "");

/**
 * The service's dir holding the run dirs a requester files under `requesterBase`. `/mnt/c/x` and `C:\x`
 * name the same one, and a Windows spelling is case-folded, as Windows folds it. The base is hashed so
 * any requester depth fits one ext4 name.
 */
export function serviceRunsBase(requesterBase, root) {
  const base = canonical(requesterBase);
  const folded = isWindowsPath(base + "/") ? base.toLowerCase() : base;
  return join(root, createHash("sha1").update(folded || "/").digest("hex").slice(0, 16));
}

/** The service's dir for a requester's results dir: its base's dir, then the run's own name. */
export function serviceRunDir(requesterDir, root) {
  const dir = canonical(requesterDir);
  const cut = dir.lastIndexOf("/");
  const name = dir.slice(cut + 1);
  if (cut < 0 || !SEGMENT.test(name)) throw new Error(`swarm: ${requesterDir} does not name a results directory`);
  return join(serviceRunsBase(dir.slice(0, cut), root), name);
}

const readdir = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

// A requester spelling, kept exactly as the record wrote it (its own separators and case), or null.
function requesterSpelling(value) {
  if (typeof value !== "string" || !value) return null;
  const dir = canonical(value);
  const cut = dir.lastIndexOf("/");
  return cut > 0 && SEGMENT.test(dir.slice(cut + 1)) ? value : null;
}

/**
 * The one pair a run has: the service dir that holds it and the requester spelling it
 * answers to. Lookup, resume, mirror listing and the re-key all use it, so a run id never
 * disagrees with the mirror; `requesterDir` is the record's spelling (a minted run's own).
 */
export function resolveServiceRun(serviceRoot, { key, name, record, requesterDir } = {}) {
  if (typeof key !== "string" || !SEGMENT.test(key) || typeof name !== "string" || !SEGMENT.test(name)) {
    throw new Error(`swarm: ${key}/${name} is not a service run dir — it does not name a results directory`);
  }
  const spelling = requesterSpelling(record?.requester) ?? requesterSpelling(requesterDir);
  if (!spelling) throw new Error(`swarm: the service run ${key}/${name} records no requester spelling`);
  return { id: key + "/" + name, serviceDir: join(serviceRoot, key, name), requesterDir: spelling };
}

// Regular files only: a symlink in a run dir is never followed out of it.
function listFiles(dir, prefix = "", files = {}) {
  for (const name of readdir(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) listFiles(path, prefix + name + "/", files);
    else if (stat?.isFile()) files[prefix + name] = [stat.size, stat.mtimeMs];
  }
  return files;
}

/** Every run dir that recorded its requester's spelling, with each file's `[size, mtimeMs]`. */
export function listServiceRuns(root) {
  const runs = [];
  for (const key of readdir(root)) {
    for (const name of readdir(join(root, key))) {
      const dir = join(root, key, name);
      let record;
      try {
        record = readWslRecord(dir);
      } catch {
        continue;
      }
      let run;
      try {
        run = resolveServiceRun(root, { key, name, record });
      } catch {
        continue;
      }
      runs.push({ id: run.id, dir: run.requesterDir, files: listFiles(dir) });
    }
  }
  return runs;
}

// The run dir an endpoint names by `<key>/<name>`, or null.
export function runDirById(root, key, name) {
  if (!SEGMENT.test(key) || !SEGMENT.test(name)) return null;
  const dir = join(root, key, name);
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null;
}

/** A regular file inside a run dir, or null for anything that would leave it or is not a file. */
export function runFile(dir, segments) {
  if (!segments.length || !segments.every((segment) => SEGMENT.test(segment))) return null;
  const file = join(dir, ...segments);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const inside = relative(realpathSync(dir), realpathSync(file));
  return inside && !inside.startsWith(".." + sep) && inside !== ".." ? file : null;
}

/** Asks the run's engine to stop, the way `swarm stop` does in place. False when no run was started there. */
export function stopServiceRun(dir) {
  if (!existsSync(join(dir, "run.log"))) return false;
  writeFileSync(stopPath(dir), "");
  return true;
}

// Windows folds case on the same path; an ext4 path does not.
const foldCanon = (path) => (isWindowsPath(path + "/") ? path.toLowerCase() : path);

const underCanon = (path, base) => {
  const candidate = foldCanon(path);
  const root = foldCanon(base);
  return candidate === root || candidate.startsWith(root + "/");
};

// A Windows canonical path respelled the way the record writes it: a mount spelling stays a mount,
// backslashes stay backslashes, and a forward-slash drive spelling keeps forward slashes.
function respell(canon, convention) {
  if (convention.kind === "mount") {
    const win = /^([A-Za-z]):\/(.*)$/.exec(canon);
    return win ? `/mnt/${win[1].toLowerCase()}/${win[2]}` : canon;
  }
  if (convention.kind === "win") return canon.replaceAll("/", convention.sep);
  return canon;
}

function conventionOf(requester) {
  if (/^\/mnt\/[A-Za-z]\//.test(requester)) return { kind: "mount", sep: "/" };
  if (/^[A-Za-z]:[\\/]/.test(requester)) return { kind: "win", sep: requester.includes("\\") ? "\\" : "/" };
  return { kind: "posix", sep: "/" };
}

/**
 * The requester spelling a run answers to after the base moves from `oldRuns` to `newRuns`, in the
 * record's own convention, or null when the run is filed under neither base. A record already under
 * `newRuns` is returned unchanged, so a retry after the record write does not respell it differently.
 */
function retargetRequester(requester, oldRuns, newRuns) {
  const here = canonical(requester);
  const oldBase = canonical(oldRuns);
  const newBase = canonical(newRuns);
  if (underCanon(here, newBase)) return requester;
  if (!underCanon(here, oldBase)) return null;
  const tail = here.slice(oldBase.length);
  // Keep the record's own casing for everything above the anchor: only `runs` becomes `output`. A
  // destination under a different parent cannot borrow that casing, so its own spelling is used.
  const oldParent = oldBase.slice(0, oldBase.lastIndexOf("/"));
  const newParent = newBase.slice(0, newBase.lastIndexOf("/"));
  const newAnchor = newBase.slice(newBase.lastIndexOf("/") + 1);
  const base = foldCanon(newParent) === foldCanon(oldParent) ? here.slice(0, oldParent.length) + "/" + newAnchor : newBase;
  return respell(base + tail, conventionOf(requester));
}

// The hash key a requester spelling names under `root`.
function keyFor(requester, root) {
  const dir = canonical(requester);
  return basename(serviceRunsBase(dir.slice(0, dir.lastIndexOf("/")), root));
}

// EPERM/EBUSY against a concurrent reader is the known Windows failure (see results.mjs); a few quick
// retries cover it, and anything else fails straight away.
function renameWithRetry(fs, from, to, { attempts, delayMs }) {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt >= attempts) throw error;
      sleepSync(delayMs * attempt);
    }
  }
}

/**
 * Re-key the service store after the root moved: select each run by location and requester,
 * rewrite the requester atomically, then rename the run dir with an EPERM/EBUSY retry; both
 * steps re-derive the key, are idempotent, and refuse a populated destination.
 */
export function rekeyServiceRuns({
  root,
  oldRuns,
  newRuns,
  fs = nodeFs,
  readRecord = readWslRecord,
  writeRecord = writeWslRecord,
  attempts = RENAME_ATTEMPTS,
  delayMs = RENAME_BACKOFF_MS,
} = {}) {
  const rekeyed = [];
  if (!root || !oldRuns || !newRuns) return { rekeyed };
  const names = (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  };
  for (const key of names(root)) {
    if (!SEGMENT.test(key)) continue;
    for (const name of names(join(root, key))) {
      if (!SEGMENT.test(name)) continue;
      const dir = join(root, key, name);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      let record;
      let pair;
      try {
        record = readRecord(dir);
        pair = resolveServiceRun(root, { key, name, record });
      } catch {
        continue;
      }
      const target = retargetRequester(pair.requesterDir, oldRuns, newRuns);
      if (target === null) continue;
      const desiredKey = keyFor(target, root);
      const to = join(root, desiredKey, name);
      const collision = () => new Error(`swarm: ${dir} and ${to} both hold run ${name} — inspect each, preserve what differs and reconcile before re-keying`);
      // The destination is checked before the record write, so a refusal changes nothing at all.
      if (desiredKey !== key && fs.lstatSync(to, { throwIfNoEntry: false })) throw collision();
      // (1) The record first, atomically: a crash after this leaves a run whose dir the retry finds
      // by location, because selection never keys off the spelling it just wrote.
      if (target !== pair.requesterDir) writeRecord(pair.serviceDir, { ...record, requester: target });
      // (2) The hash dir. Its key comes from where the record says the run now lives.
      if (desiredKey === key) {
        if (target !== pair.requesterDir) rekeyed.push({ id: key + "/" + name, serviceDir: pair.serviceDir, requesterDir: target });
        continue;
      }
      // A destination that appeared while the record was rewritten still refuses before the move.
      if (fs.lstatSync(to, { throwIfNoEntry: false })) throw collision();
      const keyDir = join(root, desiredKey);
      const created = !fs.lstatSync(keyDir, { throwIfNoEntry: false });
      if (created) fs.mkdirSync(keyDir, { recursive: true });
      try {
        renameWithRetry(fs, dir, to, { attempts, delayMs });
      } catch (error) {
        // rmdir only: never remove anything the failed attempt did not just create.
        if (created) {
          try {
            fs.rmdirSync(keyDir);
          } catch {
            /* not empty, or already gone */
          }
        }
        throw new Error(`swarm: could not move ${dir} to ${to} (${error?.code ?? error?.message}) — close whatever holds it and re-run`, { cause: error });
      }
      // The legacy key dir is empty once its last run has moved; rmdir only, never recursive.
      try {
        fs.rmdirSync(join(root, key));
      } catch {
        /* still holds another run, or already gone */
      }
      rekeyed.push({ id: desiredKey + "/" + name, serviceDir: to, requesterDir: target });
    }
  }
  return { rekeyed };
}
