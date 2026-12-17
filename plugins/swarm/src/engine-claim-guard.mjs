// The per-resultsDir mutation fence: `withEngineMutation` serializes every protected results
// write under one hard mutex and re-verifies the bound claim inside it at the commit point.
// The mutex is broken only on same-host pid-dead proof — never by age, a foreign host or a
// pid-less line. Neutral leaf module: it imports no other swarm module except the host token
// and the shared lock primitives.
import {
  closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync,
  unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { hostId } from "./wsl/paths.mjs";
import {
  formatLockLine, incompletePublication, pidAlive, publishLockFile, readLockFile, resolveStrandedClaim,
  sameLockIdentity, sleepSync, strandedLockClaim, sweepLockScratch, takeOverLock,
} from "./lock-file.mjs";

const REAL_FS = {
  mkdirSync, readFileSync, readdirSync, statSync, renameSync, unlinkSync, linkSync, writeFileSync,
  openSync, writeSync, closeSync, fstatSync,
};

export const MUTATION_LOCK = ".engine.mutation.lock";

export function mutationLockPath(dir) {
  return join(dir, MUTATION_LOCK);
}

/** The claim this engine bound is no longer the canonical one — stop writing. */
export class EngineClaimLost extends Error {
  constructor(dir, claim) {
    super(`engine claim for ${dir} was lost — ${claim?.path ?? dir} no longer holds this engine's claim`);
    this.name = "EngineClaimLost";
    this.dir = dir;
    this.claim = claim ?? null;
  }
}

/**
 * The mutation mutex is held by an owner this contender could not prove dead, or a takeover
 * displaced a live claimant it could not put back. `holder` is `{ pid, host, ageMs }` (fields
 * null when unreadable); `orphanPath` names the preserved displaced claim. No publication is
 * retained on this path: the contender that gave up holds no lock.
 */
export class EngineMutationBusy extends Error {
  constructor(dir, lockPath, holder, { orphanPath } = {}) {
    if (orphanPath) {
      super(`a live claimant of ${lockPath} was displaced and could not be restored — its claim is `
        + `preserved at ${orphanPath}; confirm no writer is running for ${dir}, restore that file to `
        + `${lockPath}, then retry.`);
    } else {
      const who = holder?.pid != null
        ? `pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ""}`
        : "an unreadable owner";
      const age = holder?.ageMs != null ? `, ${holder.ageMs} ms old` : "";
      super(`${lockPath} is held by ${who}${age} — confirm no engine is running for ${dir}, `
        + `then delete ${lockPath} and retry.`);
    }
    this.name = "EngineMutationBusy";
    this.dir = dir;
    this.lockPath = lockPath;
    this.holder = holder ?? null;
    this.orphanPath = orphanPath ?? null;
  }
}

function defaultVerify(claim, _fs) {
  if (!claim || typeof claim.path !== "string") return false;
  return sameLockIdentity(readLockFile(claim.path, _fs), claim);
}

// One registry per process, keyed by the resolved results dir, so a writer that knows only
// the path finds the claim its entry point bound.
const BINDINGS = new Map();
const keyOf = (dir) => resolve(dir);

/** Bind a claim handle `{ path, ino, line }` to `dir` for the engine's whole lifetime. */
export function bindEngineClaim(dir, claim, verify) {
  if (!claim || typeof claim.path !== "string") {
    throw new TypeError("bindEngineClaim needs a claim handle { path, ino, line }");
  }
  BINDINGS.set(keyOf(dir), { claim, verify: typeof verify === "function" ? verify : null });
}

/** Remove the binding. After this the fence has nothing to verify (release is next). */
export function unbindEngineClaim(dir) {
  BINDINGS.delete(keyOf(dir));
}

/** The claim currently bound for `dir`, or null. */
export function boundEngineClaim(dir) {
  return BINDINGS.get(keyOf(dir))?.claim ?? null;
}

/**
 * Reject a caller-supplied handle that is not the one bound for `dir`: a runPlan that
 * claimed authority but ran under a different handle would leave its writes unverified.
 */
export function assertEngineClaimBound(dir, claim) {
  const bound = BINDINGS.get(keyOf(dir))?.claim;
  const same = bound && claim && bound.path === claim.path && bound.line === claim.line
    && (claim.ino == null || bound.ino === claim.ino);
  if (!same) throw new Error(`engine claim for ${dir} is not bound to the given handle`);
}

/**
 * Re-verify the bound claim for `dir`. A no-op when nothing is bound — a plain unit test or
 * a helper that is not an engine has no claim to assert — and `EngineClaimLost` when a bound
 * claim no longer owns the canonical path.
 */
export function assertClaimHeld(dir, { fs = REAL_FS } = {}) {
  const entry = BINDINGS.get(keyOf(dir));
  if (!entry) return true;
  const held = entry.verify ? entry.verify(entry.claim) : defaultVerify(entry.claim, fs);
  if (!held) throw new EngineClaimLost(dir, entry.claim);
  return true;
}

function acquireMutex(dir, { fs, waitMs, isAlive, self }) {
  const lockPath = mutationLockPath(dir);
  fs.mkdirSync(dir, { recursive: true });
  sweepLockScratch(dir, { fs });
  const line = formatLockLine(process.pid, self);
  const deadline = Date.now() + waitMs;
  // Attempts cover the entire bounded wait: a fixed small cap would refuse a contender
  // seconds before the wait it advertised.
  const maxAttempts = Math.max(1, Math.ceil(waitMs / 10) + 2);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // A stranded claim beside the lock is put back before anything is published into the
    // gap it left; only an unrestorable one refuses, and then with no lock of ours held.
    const stranded = resolveStrandedClaim(lockPath, { fs, isAlive });
    if (stranded?.orphanPath) {
      throw new EngineMutationBusy(dir, lockPath, null, { orphanPath: stranded.orphanPath });
    }
    // The owner line is published complete, so a crash cannot leave a pid-less lock that
    // no contender can prove dead.
    const published = publishLockFile(lockPath, line, { fs });
    if (published.published) {
      const mutex = { path: lockPath, ino: published.ino, line };
      // A takeover that crashed between our check and this publication leaves a claim we
      // must not publish past: give the publication back, so the refusal leaks no lock.
      const late = strandedLockClaim(lockPath, { fs, isAlive });
      if (late) {
        releaseMutex(mutex, fs);
        throw new EngineMutationBusy(dir, lockPath, null, { orphanPath: late });
      }
      return mutex;
    }
    const holder = readLockFile(lockPath, fs);
    // A torn line is a publication killed between create and write: no owner can be
    // named, and past the grace window no publisher can still be inside that window.
    const provablyDead = holder !== null && holder.host === self && holder.pid !== null && !isAlive(holder.pid);
    if (provablyDead || incompletePublication(holder)) {
      const taken = takeOverLock(lockPath, holder, { fs, attempt });
      // A displaced claim we could not put back is unresolved for every contender: refuse
      // rather than publish into the gap it left.
      if (taken.orphaned) {
        throw new EngineMutationBusy(dir, lockPath, holderOf(holder), { orphanPath: taken.stalePath });
      }
      continue; // cleared -> retry the publish; raced -> re-judge the file now there
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new EngineMutationBusy(dir, lockPath, holderOf(holder));
    sleepSync(Math.min(10, remaining));
  }
  throw new EngineMutationBusy(dir, lockPath, holderOf(readLockFile(lockPath, fs)));
}

function holderOf(holder) {
  if (!holder) return null;
  return { pid: holder.pid, host: holder.host, ageMs: Math.max(0, Date.now() - holder.mtimeMs) };
}

function releaseMutex(mutex, fs) {
  const current = readLockFile(mutex.path, fs);
  if (!sameLockIdentity(current, mutex)) return; // a successor's mutex is not ours to unlink
  try { fs.unlinkSync(mutex.path); } catch { /* already released */ }
}

// The mutex this process already holds, by resolved results dir. A guarded helper may call
// another guarded helper (a tree cut holds the fence while every per-tree record write runs);
// the inner call inherits the held mutex rather than waiting on a hard lock it already owns.
const HELD = new Map();

/**
 * Run `fn` holding the per-resultsDir mutation mutex, re-verifying the bound claim inside
 * it before the write; `pause` fires between that check and `fn`. A nested call on a held
 * dir inherits the fence instead of self-deadlocking on the hard mutex.
 */
export function withEngineMutation(dir, fn, {
  fs = REAL_FS, pause, waitMs = 5_000, _isAlive = pidAlive, _hostId = hostId, verify = true,
  reentrant = true,
} = {}) {
  const key = keyOf(dir);
  const held = HELD.get(key);
  if (held && reentrant) {
    if (verify) assertClaimHeld(dir, { fs });
    if (typeof pause === "function") pause();
    held.depth += 1;
    try { return fn(); } finally { held.depth -= 1; }
  }
  const self = _hostId();
  const mutex = acquireMutex(dir, { fs, waitMs, isAlive: _isAlive, self });
  if (!held) HELD.set(key, { depth: 1, mutex });
  try {
    if (verify) assertClaimHeld(dir, { fs });
    if (typeof pause === "function") pause();
    return fn();
  } finally {
    if (!held) HELD.delete(key);
    releaseMutex(mutex, fs);
  }
}
