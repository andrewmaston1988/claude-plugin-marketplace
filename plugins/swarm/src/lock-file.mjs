// The parts every swarm lock shares: the line it carries, how that line is read and
// compared, publishing a complete owner line in one step, the rename/prove/restore
// takeover, and the scratch sweep. The engine lock, the mutation mutex, the session lock
// and the migration lease all read through here, so one spelling and one identity rule
// cannot drift between them.
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

// One age default for every scratch sweep and incomplete-publication recovery.
export const LOCK_SCRATCH_STALE_MS = 60_000;

/** The one owner-line spelling: `<iso> <pid> <host>`, without its newline. */
export function formatLockLine(pid = process.pid, host, now = new Date()) {
  return `${now.toISOString()} ${pid} ${host ?? ""}`.trim();
}

const lockBody = (line) => (String(line).endsWith("\n") ? String(line) : `${line}\n`);

// A Windows share answers EBUSY/EPERM for a moment while another process has the file
// open. One retry keeps a one-shot stat failure from making a caller's own lock foreign.
function statWithRetry(path, fs) {
  try { return fs.statSync(path); } catch {
    try { return fs.statSync(path); } catch { return null; }
  }
}

export function readLockFile(path, fs) {
  let line;
  try { line = fs.readFileSync(path, "utf8").trim(); } catch { return null; }
  let mtimeMs = Date.now(), ino = null;
  const st = statWithRetry(path, fs);
  if (st) { mtimeMs = st.mtimeMs; ino = st.ino ?? null; }
  const parts = line.split(" ");
  const pid = Number.parseInt(parts[1], 10) || null;
  const host = parts.slice(2).join(" ").trim() || null;
  return { iso: parts[0], pid, host, mtimeMs, ino, line };
}

// An empty canonical lock older than the publication window: the shape a kill between
// `openSync("wx")` and the owner write leaves on a volume with no hard links. No live
// publisher can still be in that two-syscall window, so a contender may reclaim it. A
// line with content but no parseable pid is not this case — it proves nothing and stays.
export function incompletePublication(owner, { now = Date.now(), graceMs = LOCK_SCRATCH_STALE_MS } = {}) {
  return owner != null && owner.line === "" && now - owner.mtimeMs >= graceMs;
}

// The very file judged: inode, line and mtime. A takeover uses this to prove the file it
// moved is the one it read, not a racer's claim or the same owner's refreshed lease.
export const sameLockFile = (a, b) => a !== null && b !== null
  && a.ino != null && b.ino != null && a.ino === b.ino && a.line === b.line && a.mtimeMs === b.mtimeMs;

// The one ownership proof. A reliable identity is an inode on both sides: a stat that
// failed or a handle built without one proves nothing, so it matches nothing.
export const sameLockIdentity = (a, b) => a !== null && b !== null
  && b.ino != null && a.ino === b.ino && a.line === b.line;

// A permission failure is not death: only ESRCH — or no pid — reads as gone.
export function pidAlive(pid, _kill = (p, sig) => process.kill(p, sig)) {
  if (pid === null || pid === undefined) return false;
  try { _kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; }
}

// The writers are synchronous by contract, so a contended lock is a bounded synchronous
// spin. One cell, never signalled, is enough for every waiter.
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms) {
  if (!(ms > 0)) return;
  try { Atomics.wait(SLEEP_CELL, 0, 0, ms); } catch { /* a busy wait would also do */ }
}

// Errors that mean the volume does not do hard links, not that the path is taken.
const LINK_UNSUPPORTED = new Set(["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EXDEV"]);

// A private temp written complete, with the inode captured from its own handle: a later
// stat failure cannot cost the caller the identity it publishes.
function writeOwnerFile(tmp, line, fs) {
  const fd = fs.openSync(tmp, "wx");
  try {
    const ino = fs.fstatSync(fd).ino;
    if (ino == null) throw new Error(`cannot prove the identity of the lock published at ${tmp}`);
    fs.writeSync(fd, line);
    return ino;
  } finally {
    try { fs.closeSync(fd); } catch { /* nothing left to close */ }
  }
}

// Publish `line` at `path` with a private temp and a no-replace hard link: one winner,
// and a canonical lock that never exists without its owner. A reaped temp (a publisher
// suspended past the sweep window) is rewritten once, so ENOENT never reaches a caller.
export function publishLockFile(path, line, { fs } = {}) {
  const body = lockBody(line);
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    for (let attempt = 0; ; attempt++) {
      try { fs.unlinkSync(tmp); } catch { /* no earlier attempt's temp */ }
      let ino;
      try { ino = writeOwnerFile(tmp, body, fs); } catch (e) {
        if (e?.code === "ENOENT" && attempt === 0) continue;
        throw e;
      }
      try {
        fs.linkSync(tmp, path);
        return { published: true, ino };
      } catch (e) {
        if (e?.code === "EEXIST") return { published: false, ino: null };
        if (e?.code === "ENOENT" && attempt === 0) continue;
        if (!LINK_UNSUPPORTED.has(e?.code)) throw e;
        return exclusivePublish(path, body, fs);
      }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  }
}

// A volume that creates files but refuses hard links still needs one winner. The
// exclusive create is that step; the line lands on the handle we own, and a write that
// fails removes the canonical path rather than leaving it ownerless.
function exclusivePublish(path, line, fs) {
  const body = lockBody(line);
  let fd;
  try { fd = fs.openSync(path, "wx"); } catch (e) {
    if (e?.code === "EEXIST") return { published: false, ino: null };
    throw e;
  }
  try {
    let ino;
    try {
      ino = fs.fstatSync(fd).ino;
      if (ino == null) throw new Error(`cannot prove the identity of the lock published at ${path}`);
      fs.writeSync(fd, body);
      return { published: true, ino };
    } catch (e) {
      // A failed claim must not leave a pid-less canonical lock no contender can prove dead.
      try {
        const ours = fs.fstatSync(fd).ino;
        if (ours != null && fs.statSync(path).ino === ours) fs.unlinkSync(path);
      } catch { /* a contender already moved it */ }
      throw e;
    }
  } finally {
    try { fs.closeSync(fd); } catch { /* nothing left to close */ }
  }
}

// Restore the claim moved to `stalePath` without renaming over the canonical path: a
// no-replace link keeps a racer's inode, and a volume that refuses links gets the same
// line by exclusive create. "taken" is a newer claim; "orphaned" keeps the private copy.
export function restoreLockClaim(stalePath, path, { fs, line } = {}) {
  let outcome = "orphaned";
  try {
    fs.linkSync(stalePath, path);
    outcome = "restored";
  } catch (e) {
    if (e?.code === "EEXIST") outcome = "taken";
    else if (typeof line === "string" && line) {
      try {
        outcome = exclusivePublish(path, line, fs).published ? "republished" : "taken";
      } catch { /* orphaned: the private copy stays for recovery */ }
    }
  }
  if (outcome !== "orphaned") {
    try { fs.unlinkSync(stalePath); } catch { /* already gone */ }
  }
  return outcome;
}

// Takeovers this process is running right now. A stale file in that set is in progress,
// never an abandoned claim, and the distinction is what keeps a contender from refusing
// on a sibling's two-syscall window.
const ACTIVE_TAKEOVERS = new Set();

/**
 * Clear a stale lock by moving it to a private name, proving the moved file is the one
 * judged (`sameLockFile`), then unlinking it. A displaced fresh claim is put back by the
 * shared no-replace rule; `orphaned` means no restore worked and the caller must refuse.
 */
export function takeOverLock(path, owner, { fs, pid = process.pid, attempt = 0 } = {}) {
  const stalePath = `${path}.stale-${pid}-${attempt}`;
  ACTIVE_TAKEOVERS.add(stalePath);
  try {
    try { fs.renameSync(path, stalePath); } catch { return { cleared: false, retry: true }; }
    const moved = readLockFile(stalePath, fs);
    if (!sameLockFile(moved, owner)) {
      const outcome = restoreLockClaim(stalePath, path, { fs, line: moved?.line });
      return {
        cleared: false, retry: false, raced: true, restored: outcome === "restored",
        ...(outcome === "orphaned" && { orphaned: true }), pid: moved?.pid ?? null, stalePath,
      };
    }
    try { fs.unlinkSync(stalePath); } catch { /* already gone */ }
    return { cleared: true };
  } finally {
    ACTIVE_TAKEOVERS.delete(stalePath);
  }
}

// The scratch a lock can leave beside itself: a publication temp, alive for two syscalls,
// and a displaced claim kept at `<lock>.stale-*` for recovery.
const TEMP_SUFFIX_RE = /\.\d+\.[0-9a-f]+\.tmp$/;
const STALE_SUFFIX_RE = /\.stale-\d+-[0-9a-f]+$/;

/** "temp", "stale" or null for a name a lock left beside itself. */
export function lockScratchKind(name) {
  const s = String(name);
  if (TEMP_SUFFIX_RE.test(s)) return "temp";
  if (STALE_SUFFIX_RE.test(s)) return "stale";
  return null;
}

// Classify `.stale-*` files in `dir` (optionally filtered to `prefix`) into abandoned
// `stranded` claims vs in-flight `active` takeovers. Shared by lock recovery and migrate-home.
export function classifyStaleClaims(dir, { fs, prefix = "", isAlive = pidAlive } = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return { stranded: [], active: [] }; }
  const stranded = [];
  const active = [];
  for (const name of names) {
    if ((prefix && !name.startsWith(prefix)) || lockScratchKind(name) !== "stale") continue;
    const p = join(dir, name);
    if (ACTIVE_TAKEOVERS.has(p)) { active.push(p); continue; }
    const m = /\.stale-(\d+)-/.exec(name);
    const taker = m ? Number.parseInt(m[1], 10) : null;
    if (taker !== null && taker !== process.pid && isAlive(taker)) { active.push(p); continue; }
    stranded.push(p);
  }
  return { stranded, active };
}

// A stranded claim beside `lockPath`, or null when every stale there belongs to a live
// takeover. A stale named for our own pid is not active — we are not running it — so a
// failed takeover of ours is resolved by the caller rather than ignored forever.
export function strandedLockClaim(lockPath, { fs, isAlive = pidAlive } = {}) {
  return classifyStaleClaims(dirname(lockPath), { fs, prefix: `${basename(lockPath)}.stale-`, isAlive }).stranded[0] ?? null;
}

/**
 * Put a stranded claim back where it belongs before publishing into the gap it left:
 * no-replace, so a claim that arrived first keeps the canonical path. `orphaned` is the
 * one unresolved outcome and the caller must refuse naming the preserved file.
 */
export function resolveStrandedClaim(lockPath, { fs, isAlive = pidAlive } = {}) {
  const stalePath = strandedLockClaim(lockPath, { fs, isAlive });
  if (!stalePath) return null;
  const moved = readLockFile(stalePath, fs);
  const outcome = restoreLockClaim(stalePath, lockPath, { fs, line: moved?.line });
  return outcome === "orphaned" ? { orphanPath: stalePath } : { resolved: outcome, stalePath };
}

/**
 * Remove lock scratch older than `maxAgeMs`. `eligible(name, kind)` is the caller's
 * eligibility rule (a session lock's own names, a run dir's locks); by default only
 * publication temps go — a displaced claim is the recovery copy and is never reaped.
 */
export function sweepLockScratch(dir, {
  fs, now = Date.now(), maxAgeMs = LOCK_SCRATCH_STALE_MS, eligible,
} = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    const kind = lockScratchKind(name);
    if (!kind) continue;
    if (eligible ? !eligible(name, kind) : kind !== "temp") continue;
    const p = join(dir, name);
    try {
      if (now - fs.statSync(p).mtimeMs >= maxAgeMs) { fs.unlinkSync(p); removed += 1; }
    } catch { /* raced with its publisher */ }
  }
  return removed;
}
