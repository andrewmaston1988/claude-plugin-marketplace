// One mapping for every per-session artifact: the raw hook id is hashed, never used as a
// filename. The lock sits beside the directory it protects, never inside it, because a
// created-then-unlinked child would refresh the mtime the SessionStart sweep measures.
import { createHash } from "node:crypto";
import {
  closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { engineAlive } from "./engine-lock.mjs";
import { hostId } from "./wsl/paths.mjs";
import {
  formatLockLine, incompletePublication, publishLockFile, readLockFile, resolveStrandedClaim,
  sameLockIdentity, sleepSync, sweepLockScratch, takeOverLock,
} from "./lock-file.mjs";

const REAL_FS = {
  mkdirSync, readFileSync, readdirSync, statSync, renameSync, unlinkSync, writeFileSync, linkSync,
  openSync, writeSync, closeSync, fstatSync,
};

export const SESSIONS_DIR = ".sessions";
export const LOCKS_DIR = ".locks";
const ENCODED_DIR_RE = /^s[0-9a-f]{32}$/;
// A lock younger than a minute belongs to a writer that may still be mid-write; only past
// it, and only after the holder is proven dead, may the sweep take it over.
export const SESSION_LOCK_STALE_MS = 60_000;
const DEFAULT_WAIT_MS = 250;
const RETRY_MS = 10;

/** The deterministic, filesystem-safe directory name for any payload id. */
export function sessionDirName(id) {
  const hex = createHash("sha256").update(String(id), "utf8").digest("hex");
  return `s${hex.slice(0, 32)}`;
}

/** The directory holding one session's artifacts. */
export function sessionDir(home, id) {
  return join(home, SESSIONS_DIR, sessionDirName(id));
}

// The lock basename comes from the encoded directory name, never the raw id: the sweep sees
// only `s<32 hex>` children, while a writer can hold any payload id. Re-hashing the directory
// name would put the two on different files, so callers pass the encoded name they already
// have.
export function sessionLockPath(home, id) {
  return join(home, SESSIONS_DIR, LOCKS_DIR, `${sessionDirName(id)}.lock`);
}

function lockPathForDirName(home, dirName) {
  if (!ENCODED_DIR_RE.test(String(dirName))) {
    throw new TypeError(`trySessionLock needs the encoded session directory name, got ${JSON.stringify(dirName)}`);
  }
  return join(home, SESSIONS_DIR, LOCKS_DIR, `${dirName}.lock`);
}

// Pre-upgrade port-touch logs sat at the home root under the raw id. Nothing writes this
// form any more; the reader still unions it through the cutover and the sweep keeps its TTL.
// An id with a separator could never have named a root file, so it has no legacy path.
export const LEGACY_TOUCHED_PREFIX = ".port-touched-";
export function legacyTouchedPath(home, id) {
  const name = `${LEGACY_TOUCHED_PREFIX}${id}`;
  return name === basename(name) ? join(home, name) : null;
}

// Never on age alone: the same host's token and a pid that cannot be signalled (ESRCH) are
// required. A foreign host, a missing host token or an unparseable pid proves nothing and is
// left alone — the sweep skips the session and a waiting writer times out as the accepted
// loss. The exception is a torn line, which no publisher writes on purpose: past the grace
// window it is a publication that died between create and write.
function staleSessionLock(owner, { isAlive, hostIdFn, now }) {
  if (!owner) return false;
  if (incompletePublication(owner, { now: now(), graceMs: SESSION_LOCK_STALE_MS })) return true;
  if (typeof owner.pid !== "number" || !owner.host) return false;
  if (owner.host !== hostIdFn()) return false;
  if (now() - owner.mtimeMs < SESSION_LOCK_STALE_MS) return false;
  return !isAlive(owner.pid);
}

// One atomic claim per attempt: a holder is never visible with no pid in it (publishLockFile).
// The identity comes from the file we published, never a later stat of the canonical path.
// A stale holder is broken by the shared rename/prove/restore takeover.
function claimSessionLock(lockPath, { fs, isAlive, hostIdFn, now }) {
  fs.mkdirSync(dirname(lockPath), { recursive: true });
  const line = formatLockLine(process.pid, hostIdFn());
  for (let attempt = 0; attempt < 4; attempt++) {
    // The same recovery every lock caller applies: put a stranded claim back first, and
    // only an unrestorable one refuses.
    const stranded = resolveStrandedClaim(lockPath, { fs, isAlive });
    if (stranded?.orphanPath) return null;
    const published = publishLockFile(lockPath, line, { fs });
    if (published.published) return { path: lockPath, ino: published.ino, line };

    const owner = readLockFile(lockPath, fs);
    if (!staleSessionLock(owner, { isAlive, hostIdFn, now })) return null;
    const taken = takeOverLock(lockPath, owner, { fs, attempt });
    if (taken.retry) continue;
    // Cleared -> retry the publish; raced or orphaned -> the claim is not ours to clear.
    if (!taken.cleared) return null;
  }
  return null;
}

// The sweep's claim: one attempt, no directory creation for the session, and a stale lock is
// taken over only through the proven-dead rule. Returns `{ path, ino, line }` or null, so the
// sweep can skip a session it cannot lock instead of deleting under a live writer.
export function trySessionLock(home, dirName, { fs = REAL_FS, _isAlive = engineAlive, _hostId = hostId } = {}) {
  return claimSessionLock(lockPathForDirName(home, dirName), {
    fs, isAlive: _isAlive, hostIdFn: _hostId, now: Date.now,
  });
}

// Ownership-checked release: unlink only when the canonical path still holds the very inode
// and line this writer claimed. A writer displaced by a takeover neither writes (see
// withSessionWrite) nor removes the new holder's lock.
export function releaseSessionLock(handle, { fs = REAL_FS } = {}) {
  if (!handle?.path) return false;
  if (!sameLockIdentity(readLockFile(handle.path, fs), handle)) return false;
  try { fs.unlinkSync(handle.path); return true; } catch { return false; }
}

// claimSessionLock unlinks its temp in a finally, but a hook killed between the write and
// the unlink leaves one behind, and nothing else visits `.locks`. Only a file older than
// the takeover window can be abandoned: a live attempt's temp lives for two syscalls. The
// scratch suffixes are the shared lock-file ones, so the two sweeps cannot drift.
const ABANDONED_LOCK_RE = /^s[0-9a-f]{32}\.lock/;

/** Remove temp and displaced-lock files left by a killed claimant. Returns the count. */
export function sweepAbandonedLocks(home, { now = Date.now(), fs = REAL_FS } = {}) {
  return sweepLockScratch(join(home, SESSIONS_DIR, LOCKS_DIR), {
    fs, now, maxAgeMs: SESSION_LOCK_STALE_MS,
    eligible: (name, kind) => kind !== null && ABANDONED_LOCK_RE.test(name),
  });
}

// Claim → re-check → write → release. The caller's `fn` does its own mkdir/write under the
// lock, because the sweep may have removed the directory while the writer waited: a mkdir
// made before the claim proves nothing. A peer that holds the lock past `waitMs` skips the
// write (the accepted loss) rather than writing unlocked; anything `fn` throws propagates
// after the release.
export function withSessionWrite(home, id, fn, {
  fs = REAL_FS,
  _isAlive = engineAlive,
  _hostId = hostId,
  waitMs = DEFAULT_WAIT_MS,
} = {}) {
  const lockPath = sessionLockPath(home, id);
  const deadline = Date.now() + waitMs;
  let handle = claimSessionLock(lockPath, { fs, isAlive: _isAlive, hostIdFn: _hostId, now: Date.now });
  while (!handle) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    sleepSync(Math.min(RETRY_MS, remaining));
    handle = claimSessionLock(lockPath, { fs, isAlive: _isAlive, hostIdFn: _hostId, now: Date.now });
  }
  try {
    // Immediately before the write: a writer suspended past a takeover must not append.
    if (!sameLockIdentity(readLockFile(lockPath, fs), handle)) return false;
    fn(handle);
    return true;
  } finally {
    releaseSessionLock(handle, { fs });
  }
}
