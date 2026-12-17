// One engine owns a resultsDir. The claim is `wx`, so it is one atomic step rather than a
// check followed by a write, and it is taken at the first point the run dir is known — not
// when the heartbeat starts, which is after the estimate's corpus walk. `engine.lock` is
// separate from the heartbeat: the heartbeat is rewritten every tick and read by
// status/stop, and overloading it with claim semantics would couple two contracts.
import {
  closeSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync,
  unlinkSync, utimesSync, writeSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { readHeartbeat } from "./results.mjs";
import { hostId } from "./wsl/paths.mjs";
import { MUTATION_LOCK, withEngineMutation } from "./engine-claim-guard.mjs";
import {
  formatLockLine, lockScratchKind, pidAlive, publishLockFile, readLockFile, resolveStrandedClaim,
  sameLockIdentity, takeOverLock,
} from "./lock-file.mjs";

const REAL_FS = {
  mkdirSync, openSync, writeSync, closeSync, fstatSync, readFileSync, readdirSync, statSync, renameSync,
  unlinkSync, linkSync, utimesSync, writeFileSync,
};

export function engineLockPath(dir) {
  return join(dir, "engine.lock");
}

// The migration lease sits at the Swarm home root, beside the stores it protects.
export function migrationLockPath(home) {
  return join(home, ".migrate.lock");
}

export function readEngineLock(dir, _fs = REAL_FS) {
  return readLockFile(engineLockPath(dir), _fs);
}

// The daemon-lifecycle probe, the same liveness rule the fetch lock owner is judged by.
export function engineAlive(pid, _kill) {
  return pidAlive(pid, _kill);
}

// Stale needs BOTH signals. The pid alone is wrong on Windows pid reuse — a live
// unrelated process holding the old pid reads alive, and refusing is the safe
// direction. The heartbeat alone is wrong during startup, where a fresh claim has no
// heartbeat yet. Requiring both refuses whenever in doubt.
function stale(dir, owner, heartbeatMs, isAlive, self) {
  const bound = heartbeatMs * 3;
  // No pid to probe: a legacy claimant (or one killed between create and write) left an
  // ownerless line; new claims publish the complete line, so the lock's age is the evidence.
  if (owner.pid === null) return Date.now() - owner.mtimeMs >= bound;
  // A pid means nothing on another host: probing it would judge a process that is not the
  // owner's. A legacy lock has no host; it was written by a Windows engine, so on a WSL engine
  // it is foreign too. A foreign owner is stale only when its heartbeat and its lock are both
  // past the bound: a dir reused from an earlier run can hold an old heartbeat beside a fresh lock.
  const foreign = owner.host ? owner.host !== self : self.startsWith("wsl:");
  if (!foreign && isAlive(owner.pid)) return false;
  const hb = readHeartbeat(dir);
  if (foreign) return Date.now() - owner.mtimeMs >= bound && (!hb || Date.now() - hb.mtimeMs >= bound);
  if (!hb) return true;
  if (Date.now() - hb.mtimeMs >= bound) return true;
  // Only the owner's own tick counts as evidence — the heartbeat on disk otherwise belongs
  // to a previous run that used this resultsDir.
  return hb.pid !== owner.pid;
}

// The takeover's staleness judgement, read-only: whether the claim on `dir` still looks held.
// A viewer that must not take over — `status` above all — needs the same verdict claimEngine
// makes, without touching the lock a live owner could still be writing.
export function engineClaimStale(dir, owner, { heartbeatMs = 15_000, _isAlive = engineAlive, _hostId = hostId } = {}) {
  return stale(dir, owner, heartbeatMs, _isAlive, _hostId());
}

// The two events the scheduler appends before the first heartbeat: `run-start`
// (scheduler.mjs:235-240) then `bases` (:243-246). Any other event — or any file that is
// not pure startup residue — means the run got further than a crash before its first tick.
const STARTUP_EVENTS = new Set(["run-start", "bases"]);

function startupOnlyLog(text) {
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // a torn tail write mid-run
    if (!entry || typeof entry !== "object") continue; // `null` parses; it is not an event
    if (!STARTUP_EVENTS.has(entry.event)) return false;
  }
  return true;
}

// An UNSTARTED run skeleton: the residue a claim or startup crash leaves before the first
// heartbeat. The branches below accept an allowed SUBSET; a live claim is never a skeleton.
export function unstartedRunSkeleton(dir, { heartbeatMs = 15_000, _fs = REAL_FS } = {}) {
  let entries;
  try { entries = _fs.readdirSync(dir); } catch { return false; }
  for (const name of entries) {
    const entryPath = join(dir, name);
    let st;
    try { st = _fs.statSync(entryPath); } catch { return false; }
    if (name === ".gitignore") {
      if (!st.isFile()) return false;
    } else if (name === "results") {
      if (!st.isDirectory()) return false;
      let inner;
      try { inner = _fs.readdirSync(entryPath); } catch { return false; }
      if (inner.length > 0) return false;
    } else if (name === "engine.lock") {
      const owner = readEngineLock(dir, _fs);
      if (!owner || !engineClaimStale(dir, owner, { heartbeatMs })) return false;
    } else if (name === MUTATION_LOCK) {
      if (!st.isFile()) return false;
    } else if (name === "bases.json" || name === "manifest.json" || name === "wsl.json") {
      if (!st.isFile()) return false;
    } else if (name === "run.log") {
      if (!st.isFile()) return false;
      let text;
      try { text = _fs.readFileSync(entryPath, "utf8"); } catch { return false; }
      if (!startupOnlyLog(text)) return false;
    } else if (lockScratchKind(name)) {
      // A killed publisher's temp, or a displaced claim kept for recovery: lock residue, never
      // run history, so it cannot make an unstarted run look like a populated one.
      if (!st.isFile()) return false;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Whether a run dir's `engine.lock` still has a live owner, by the same rule `claimEngine`
 * uses to take one over. The mover refuses to rename a dir this says is live. A heartbeat
 * read that throws (a concurrent rewrite) counts as live: refusing is the safe direction.
 */
export function engineLive(dir, {
  heartbeatMs = 15_000, _isAlive = engineAlive, _hostId = hostId, _fs = REAL_FS,
} = {}) {
  const owner = readEngineLock(dir, _fs);
  if (!owner) return false;
  try { return !stale(dir, owner, heartbeatMs, _isAlive, _hostId()); } catch { return true; }
}

// ── the migration lease ───────────────────────────────────────────────────────
// `.migrate.lock` has no run dir or engine heartbeat, so `stale()`'s run-dir rule does
// not apply. A same-host line is live only while its pid is alive AND its mtime moved
// within three heartbeats (a pid-less line: mtime alone); a foreign line by mtime alone.
// That bound is what makes pid reuse safe.
export function readMigrationLock(home, _fs = REAL_FS) {
  return readLockFile(migrationLockPath(home), _fs);
}

export function migrationLockLive(home, {
  heartbeatMs = 15_000, _isAlive = engineAlive, _hostId = hostId, _fs = REAL_FS,
} = {}) {
  const owner = readMigrationLock(home, _fs);
  if (!owner) {
    // Null is both "absent" and "exists, unreadable" (EACCES/EBUSY). Only a proven
    // absence is no mover: a lease we cannot read still blocks the home.
    try { _fs.readFileSync(migrationLockPath(home), "utf8"); return true; } catch (e) { return e?.code !== "ENOENT"; }
  }
  if (Date.now() - owner.mtimeMs >= heartbeatMs * 3) return false;
  const self = _hostId();
  const foreign = owner.host ? owner.host !== self : self.startsWith("wsl:");
  if (foreign) return true;
  return owner.pid === null ? true : _isAlive(owner.pid);
}

/**
 * Claim `<home>/.migrate.lock` and return `{ path, ino, line }`, `null` when a live lease
 * refuses, or `{ ok: false, orphanPath }` when an unrestorable displaced claim blocks it.
 * The stale takeover is `takeOverLock`, shared with `claimEngine`: a crashed mover's lease
 * is cleared by proof, and a racer's fresh claim is restored, never overwritten.
 */
export function claimMigrationLock(home, {
  heartbeatMs = 15_000, _fs = REAL_FS, _isAlive = engineAlive, _hostId = hostId,
} = {}) {
  _fs.mkdirSync(home, { recursive: true });
  const path = migrationLockPath(home);
  const line = formatLockLine(process.pid, _hostId());
  for (let attempt = 0; attempt < 4; attempt++) {
    // A stranded claim beside the lease is put back first; only an unrestorable one refuses.
    const stranded = resolveStrandedClaim(path, { fs: _fs, isAlive: _isAlive });
    if (stranded?.orphanPath) return { ok: false, orphanPath: stranded.orphanPath };
    // The complete line is published in one step: a writer killed here cannot leave an
    // ownerless lease that only a heartbeat interval makes recoverable.
    const published = publishLockFile(path, line, { fs: _fs });
    if (published.published) return { path, ino: published.ino, line };
    const owner = readMigrationLock(home, _fs);
    if (!owner) return null; // unreadable: cannot prove it dead, so refuse
    if (migrationLockLive(home, { heartbeatMs, _isAlive, _hostId, _fs })) return null;
    const taken = takeOverLock(path, owner, { fs: _fs, attempt });
    if (taken.cleared || taken.retry) continue;
    return null;
  }
  return null;
}

/**
 * Refresh the lease's mtime without rewriting its line, after proving the canonical path
 * still holds this claim's inode and line. The `wx` ownership, inode and line stay put, so
 * the other host reads a liveness signal it can actually see.
 */
export function refreshMigrationLock(claim, { _fs = REAL_FS } = {}) {
  if (!claim || typeof claim.path !== "string") return false;
  const current = readLockFile(claim.path, _fs);
  if (!sameLockIdentity(current, claim)) return false;
  try {
    const now = new Date();
    _fs.utimesSync(claim.path, now, now);
    return true;
  } catch { return false; }
}

/** Release only when the canonical path still holds this claim's exact inode and line. */
export function releaseMigrationLock(claim, { _fs = REAL_FS } = {}) {
  if (!claim || typeof claim.path !== "string") return false;
  const current = readLockFile(claim.path, _fs);
  if (!sameLockIdentity(current, claim)) return false;
  try { _fs.unlinkSync(claim.path); return true; } catch { return false; }
}

// The refresher runs on its own thread because Node timers do not fire while the main
// thread is blocked in a synchronous child: one `git worktree list --porcelain` can hold the
// inventory for its full 60 s timeout, past the 45 s default lease. The worker re-checks the
// inode and line before every `utimesSync`, so a released or re-claimed path is never touched.
const REFRESH_WORKER = `
const { statSync, readFileSync, utimesSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { path, ino, line, intervalMs } = workerData;
let timer = null;
function lose() {
  if (timer) clearInterval(timer);
  timer = null;
  try { parentPort.postMessage({ lost: true }); } catch {}
}
function tick() {
  let st;
  try { st = statSync(path); } catch { return lose(); }
  if (ino != null && st.ino !== ino) return lose();
  let current;
  try { current = readFileSync(path, "utf8").trim(); } catch { return lose(); }
  if (current !== String(line).trim()) return lose();
  try { const now = new Date(); utimesSync(path, now, now); } catch { return lose(); }
}
timer = setInterval(tick, intervalMs);
`;

/**
 * Keep `claim`'s lease fresh from a dedicated worker thread. `stop()` terminates it (call it
 * before releasing, so a stale worker never refreshes a reclaimed path); `lost()` reports
 * whether the worker proved it no longer holds the claim.
 */
export function startLeaseRefresher(claim, { heartbeatMs = 15_000 } = {}) {
  let lost = false;
  const intervalMs = Math.max(5, Math.floor(heartbeatMs / 3));
  const worker = new Worker(REFRESH_WORKER, {
    eval: true,
    workerData: {
      path: claim.path, ino: claim.ino ?? null, line: String(claim.line ?? "").trim(), intervalMs,
    },
  });
  worker.on("message", (m) => { if (m && m.lost) lost = true; });
  worker.on("error", () => { lost = true; });
  worker.unref();
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      try { worker.terminate(); } catch { /* already gone */ }
    },
    lost() { return lost; },
  };
}

// The dirs this mkdir actually created: `mkdirSync(recursive)` returns the first path it
// made, so the chain from there to `dir` is exactly ours. A create that reports nothing —
// or any failure — leaves the chain empty, so a refused claim removes nothing it cannot
// prove it made.
function createChain(dir, fs) {
  const first = fs.mkdirSync(dir, { recursive: true });
  if (typeof first !== "string" || !first) return [];
  const norm = (p) => {
    let s = resolve(p);
    if (process.platform === "win32") {
      if (s.startsWith("\\\\?\\UNC\\")) s = `\\\\${s.slice(8)}`;
      else if (s.startsWith("\\\\?\\")) s = s.slice(4);
      s = s.toLowerCase();
    }
    return s;
  };
  const top = norm(first);
  const out = [];
  for (let cur = resolve(dir); ;) {
    out.push(cur);
    if (norm(cur) === top) return out;
    const up = dirname(cur);
    if (up === cur) return [];
    cur = up;
  }
}

// { ok: true, pid, created, claim } when this process owns the dir; { ok: false, pid } or
// { ok: false, pid: null, orphanPath } when refused — `pid` names a live owner (null if
// unreadable) and `orphanPath` names an unrestorable displaced claim. `claim` is the handle
// every guarded writer re-verifies; `created` is the empty chain the mkdir built. The
// attempt loop runs under the per-resultsDir mutation mutex, so a protected write can never
// interleave with this claim's create, stale judgement or takeover.
export function claimEngine(dir, {
  heartbeatMs = 15_000, _fs = REAL_FS, _isAlive = engineAlive, _hostId = hostId, _mutationWaitMs,
} = {}) {
  const target = resolve(dir);
  const created = createChain(target, _fs);
  const line = formatLockLine(process.pid, _hostId());
  return withEngineMutation(dir, () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      // The shared recovery contract: restore a stranded claim before publishing into its gap.
      const stranded = resolveStrandedClaim(engineLockPath(dir), { fs: _fs, isAlive: _isAlive });
      if (stranded?.orphanPath) {
        return { ok: false, pid: null, orphanPath: stranded.orphanPath };
      }
      // One step, like the lease: the canonical claim is never visible without its owner.
      const published = publishLockFile(engineLockPath(dir), line, { fs: _fs });
      if (published.published) {
        return {
          ok: true, pid: process.pid, created, claim: { path: engineLockPath(dir), ino: published.ino, line },
        };
      }
      const owner = readEngineLock(dir, _fs);
      if (!owner || !stale(dir, owner, heartbeatMs, _isAlive, _hostId())) {
        return { ok: false, pid: owner?.pid ?? null };
      }
      const taken = takeOverLock(engineLockPath(dir), owner, { fs: _fs, attempt });
      if (taken.cleared || taken.retry) continue;
      // A racer's fresh claim was displaced and restored (or a third claimant took the
      // canonical path). It is not ours to clear: refuse, naming it.
      if (taken.orphaned) return { ok: false, pid: null, orphanPath: taken.stalePath };
      return { ok: false, pid: taken.pid ?? owner?.pid ?? null };
    }
    return { ok: false, pid: readEngineLock(dir, _fs)?.pid ?? null };
  }, { fs: _fs, _isAlive, _hostId, waitMs: _mutationWaitMs, verify: false, reentrant: false });
}

// The takeover used by the engine lock, the lease, the mutex and the session lock lives
// in lock-file.mjs; this name stays for callers that already import it here.
export { takeOverLock as takeOverStaleLock } from "./lock-file.mjs";

/** Whether `claim` still owns its canonical path — the verifier `bindEngineClaim` takes. */
export function verifyEngineClaim(claim, { _fs = REAL_FS } = {}) {
  return sameLockIdentity(readLockFile(claim?.path, _fs), claim);
}

// Only the owner may release: the canonical path must still hold that exact inode and line.
// A displaced or beaten contender — engine or mover — can neither refresh nor release the
// winner's lock. The check and the unlink run under the mutation mutex, so a takeover cannot
// land between them.
export function releaseEngine(dir, claim, { _fs = REAL_FS, _mutationWaitMs } = {}) {
  if (!claim || typeof claim.path !== "string") return;
  try {
    withEngineMutation(dir, () => {
      const current = readLockFile(engineLockPath(dir), _fs);
      if (!sameLockIdentity(current, claim)) return;
      try { _fs.unlinkSync(engineLockPath(dir)); } catch { /* already released */ }
    }, { fs: _fs, waitMs: _mutationWaitMs, verify: false, reentrant: false });
  } catch { /* a stuck mutex leaves the claim to the lease; never mask the engine's exit */ }
}

// One wording for every entry point that yields to the mover, so none drifts into
// telling the operator something different about the same lock. Carries no `swarm: `
// prefix — the CLI adds it once — and `what` names the action this caller refused.
export function migrationRefusal(home, what) {
  return `swarm migrate-home is running (${migrationLockPath(home)}) — ${what} while the home is being moved; re-run after it finishes.`;
}

// One wording for both verbs that take the claim, so `run` and `ask` cannot drift
// into telling the operator two different things about the same lock. Carries no
// `swarm: ` prefix of its own — the CLI adds that, once, to whatever it prints.
export function lockRefusal(dir, pid, verb, { orphanPath } = {}) {
  if (orphanPath) {
    return `${dir} holds an unrestorable displaced lock claim (${orphanPath}) — confirm no engine is running, restore or remove ${orphanPath} before ${verb}.`;
  }
  const host = readEngineLock(dir)?.host;
  const on = host && host !== hostId() ? ` on ${host}` : "";
  return `${dir} already has a live engine${pid ? ` (pid ${pid}${on})` : ""} — swarm status ${dir} to watch it, swarm stop ${dir} to end it before ${verb}.`;
}
