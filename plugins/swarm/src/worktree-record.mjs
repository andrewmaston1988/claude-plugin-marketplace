// A run's own record of where it put one tree: <run>/trees/<name>.json, plus the
// pre-upgrade <run>/wt-<name> scan; worktree.mjs re-exports every name here. ONE FILE PER
// TREE, never a shared index — an index races the engine's writer leaves, and a single
// `.tmp` collides when they land together. Writes are atomic (`.tmp` + rename), and the
// per-tree `.tmp` is what makes two concurrent leaves safe.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertClaimHeld, EngineMutationBusy, withEngineMutation } from "./engine-claim-guard.mjs";
import { normalizeForCompare } from "./roots.mjs";

export function treeRecordPath(resultsDir, name) {
  return join(resolve(resultsDir), "trees", `${String(name)}.json`);
}

// One fs seam for the whole record store: the read path, the drop, and the run-end sweep
// all default to it, so a caller injecting a fake filesystem reaches every operation the
// same way.
const RECORD_FS = { existsSync, readdirSync, readFileSync, rmSync, statSync };

// The record for `name`, or null when there is none, it is unreadable (a half-written
// file is a tree about to be recorded, not a reason to fail), or it cannot name a tree —
// `path` must be a non-empty string, or a reader would hand it to a path API.
export function readTreeRecord(resultsDir, name, { fs = RECORD_FS } = {}) {
  try {
    const rec = JSON.parse(fs.readFileSync(treeRecordPath(resultsDir, name), "utf8"));
    if (rec === null || typeof rec !== "object" || Array.isArray(rec)) return null;
    return typeof rec.path === "string" && rec.path ? rec : null;
  } catch { return null; }
}

// Every tree this run recorded. Discovery unions this with the `treeRoot` scan and
// the legacy scan; a malformed record is skipped rather than thrown, so one bad
// file cannot take the whole discovery down.
export function listTreeRecords(resultsDir, { fs = RECORD_FS } = {}) {
  let names;
  try { names = fs.readdirSync(join(resolve(resultsDir), "trees")); } catch { return []; }
  const out = [];
  for (const n of names) {
    // `.json.tmp` is a write in flight; anything else in here is not a record.
    if (!n.endsWith(".json")) continue;
    const rec = readTreeRecord(resultsDir, n.slice(0, -".json".length), { fs });
    if (rec) out.push(rec);
  }
  return out;
}

const LEGACY_TREE_PREFIX = "wt-";

// The single-name legacy location. The resolver, which knows whether git still has
// it registered, is the only caller that decides to use it.
export function legacyTreeDirFor(resultsDir, name) {
  return resolve(join(resultsDir, `${LEGACY_TREE_PREFIX}${name}`));
}

// The pre-upgrade trees a run left in its own dir: <run>/wt-<name>. Discovery needs
// all of them, not just the ones a name resolves to.
export function legacyTreeDirs(resultsDir) {
  const dir = resolve(resultsDir);
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && e.name.startsWith(LEGACY_TREE_PREFIX) && e.name.length > LEGACY_TREE_PREFIX.length)
    .map((e) => ({ name: e.name.slice(LEGACY_TREE_PREFIX.length), path: join(dir, e.name) }));
}

// Atomic (`.tmp` + rename) so no reader sees a half-written record. The write runs inside
// the per-resultsDir mutation fence, the mutex held across the rename and the bound claim
// re-verified just before it — the rename is the commit point, so an earlier check leaves
// the window a displaced writer needs. The per-attempt `.tmp` (`<pid>-<n>`) is unlinked and
// `EngineClaimLost` propagates on loss; `pause` is the fence's test seam, never passed.
let treeRecordAttempt = 0;

export function writeTreeRecord(resultsDir, record, { fs, pause } = {}) {
  const path = treeRecordPath(resultsDir, record.name);
  return withEngineMutation(resultsDir, () => {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp.${process.pid}-${++treeRecordAttempt}`;
    try {
      writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
      if (typeof pause === "function") pause();
      assertClaimHeld(resultsDir, { fs });
      renameSync(tmp, path);
    } catch (e) {
      try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
      throw e;
    }
    return path;
  }, { fs });
}

// Drop a tree's record with the tree. The unlink is a commit point, so it runs inside the
// same mutation fence and claim check as the write: a displaced engine must not delete the
// record its successor now owns. With `path`, only a record that provably names that tree
// is dropped: absent is a no-op, and an unreadable/unparseable record is preserved until
// its path can be verified (a re-created tree of the same name keeps its own record).
export function removeTreeRecord(resultsDir, name, { fs = RECORD_FS, path, waitMs } = {}) {
  return withEngineMutation(resultsDir, () => {
    const recordPath = treeRecordPath(resultsDir, name);
    if (path !== undefined) {
      let rec;
      try { rec = JSON.parse(fs.readFileSync(recordPath, "utf8")); } catch { return; }
      if (!rec || typeof rec !== "object" || typeof rec.path !== "string"
        || normalizeForCompare(rec.path) !== normalizeForCompare(path)) return;
    }
    try { fs.rmSync(recordPath, { force: true }); } catch { /* best effort */ }
  }, { waitMs });
}

// A drop whose mutation fence is busy is a deferral, not a failed batch: the tree is
// already gone. Returns the busy error for the caller to surface or retry, and rethrows
// every other failure. One path, so collect() and prune cannot handle the fence differently.
export function dropTreeRecord(resultsDir, name, opts = {}) {
  try { removeTreeRecord(resultsDir, name, opts); return null; }
  catch (e) {
    if (!(e instanceof EngineMutationBusy)) throw e;
    return e;
  }
}

function pathDefinitelyGone(path, fs) {
  if (!path) return true;
  if (typeof fs.statSync === "function") {
    try { fs.statSync(path); return false; } catch (e) { return e?.code === "ENOENT" || e?.code === "ENOTDIR"; }
  }
  return !fs.existsSync(path);
}

// Run-end retry: a record naming a path proven absent (ENOENT/ENOTDIR) records nothing.
// Uninspectable paths (unreachable share, EACCES) keep their record.
export function sweepDeadTreeRecords(resultsDir, { fs = RECORD_FS, waitMs, log } = {}) {
  const stranded = [];
  for (const record of listTreeRecords(resultsDir, { fs })) {
    if (!pathDefinitelyGone(record.path, fs)) continue;
    const busy = dropTreeRecord(resultsDir, record.name, { fs, path: record.path, waitMs });
    if (busy) stranded.push({ name: record.name, path: record.path, reason: busy.message });
  }
  if (typeof log === "function") {
    for (const record of stranded) {
      try { log({ ts: new Date().toISOString(), event: "record-cleanup-deferred", ...record }); } catch { /* log unwritable */ }
    }
  }
  return stranded;
}
