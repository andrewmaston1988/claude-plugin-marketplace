// The migration lease and the shared stale takeover: one proof-based takeover serves the
// engine lock and the lease, the lease stays fresh while its holder runs, and the mover's
// engine-liveness rule decides whether a run dir may be moved.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hostId } from "../src/wsl/paths.mjs";
import {
  claimMigrationLock, engineLive, migrationLockLive, migrationLockPath, readMigrationLock,
  refreshMigrationLock, releaseMigrationLock, startLeaseRefresher, takeOverStaleLock,
  engineLockPath,
} from "../src/engine-lock.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "swarm-lock-"));
const DEAD_PID = 999_999;

function writeLock(dir, pid) {
  writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${pid}\n`);
}

// ── the shared stale takeover: never rename over a fresh claim ───────────────

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (pred()) return true; await delay(10); }
  return pred();
}

function oldMigrationLock(home, { pid = DEAD_PID, host = hostId(), ageMs = 60_000 } = {}) {
  writeFileSync(migrationLockPath(home), `${new Date().toISOString()} ${pid} ${host}\n`);
  const old = new Date(Date.now() - ageMs);
  utimesSync(migrationLockPath(home), old, old);
  return readMigrationLock(home);
}

test("takeover: a displaced fresh claim is restored, and a claim landing first is never replaced", () => {
  const home = tmp();
  try {
    // A racer's fresh claim appears where the helper expects the file it moved: restore it
    // with a no-replace link, preserving its inode, line and mtime.
    const owner = oldMigrationLock(home);
    const racerLine = `${new Date().toISOString()} 777001 ${hostId()}`;
    let planted = null;
    const restoreFs = {
      ...nodeFs,
      renameSync: (from, to) => {
        nodeFs.renameSync(from, to);
        nodeFs.writeFileSync(to, `${racerLine}\n`);
        planted = { ino: nodeFs.statSync(to).ino };
      },
    };
    const restored = takeOverStaleLock(migrationLockPath(home), owner, { fs: restoreFs });
    equal(restored.cleared, false);
    equal(restored.restored, true, "the displaced fresh claim is put back");
    equal(readMigrationLock(home).line, racerLine);
    equal(readMigrationLock(home).ino, planted.ino, "the racer keeps its inode — never a rename over the path");

    // A third claimant lands canonical before the restore: the link fails EEXIST, the
    // winner is left untouched and the private file is removed.
    rmSync(migrationLockPath(home));
    const owner2 = oldMigrationLock(home);
    const winnerLine = `${new Date().toISOString()} 777003 ${hostId()}`;
    let winner = null;
    const blockedFs = {
      ...nodeFs,
      renameSync: (from, to) => {
        nodeFs.renameSync(from, to);
        nodeFs.writeFileSync(to, `${new Date().toISOString()} 777002 ${hostId()}\n`);
        nodeFs.writeFileSync(from, `${winnerLine}\n`);
        const st = nodeFs.statSync(from);
        winner = { ino: st.ino, mtimeMs: st.mtimeMs };
      },
    };
    const blocked = takeOverStaleLock(migrationLockPath(home), owner2, { fs: blockedFs });
    equal(blocked.cleared, false);
    equal(blocked.restored, false, "linkSync must fail EEXIST rather than replace the winner");
    const now = readMigrationLock(home);
    equal(now.line, winnerLine);
    equal(now.ino, winner.ino);
    equal(now.mtimeMs, winner.mtimeMs);
    ok(!existsSync(`${migrationLockPath(home)}.stale-${process.pid}-0`), "the private file is removed");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("takeover: a hard link refused for a non-EEXIST reason republishes the displaced claim", () => {
  const home = tmp();
  try {
    // A share without hard links (EPERM) cannot restore the racer's claim by link. The
    // canonical path must still hold it, or a third claimant takes the dir while the
    // racer believes it owns it.
    const owner = oldMigrationLock(home);
    const racerLine = `${new Date().toISOString()} ${process.pid} ${hostId()}`;
    const fs = {
      ...nodeFs,
      renameSync: (from, to) => {
        nodeFs.renameSync(from, to);
        nodeFs.writeFileSync(to, `${racerLine}\n`); // the racer's fresh claim, displaced
      },
      linkSync: () => { throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" }); },
    };
    const r = takeOverStaleLock(migrationLockPath(home), owner, { fs });
    equal(r.cleared, false);
    equal(r.restored, false, "a republished line is not the racer's original inode");
    equal(readMigrationLock(home)?.line, racerLine, "the displaced claim is back at the canonical path");
    equal(migrationLockLive(home, { heartbeatMs: 60_000, _isAlive: () => true }), true,
      "a third claimant reads the racer's live lease and refuses");
    ok(!existsSync(`${migrationLockPath(home)}.stale-${process.pid}-0`), "the private file is removed");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// ── the migration lease ──────────────────────────────────────────────────────

test("migrationLockLive: same-host needs a live pid and a fresh lease; foreign and pid-less follow the lease", () => {
  const home = tmp();
  try {
    equal(migrationLockLive(home), false, "no lock is no mover");
    const claim = claimMigrationLock(home);
    equal(migrationLockLive(home, { heartbeatMs: 1000 }), true);
    equal(readMigrationLock(home).line, claim.line);

    // PID reuse: the lease stopped moving, so the alive-looking pid means nothing.
    oldMigrationLock(home, { pid: process.pid, host: hostId(), ageMs: 60_000 });
    equal(migrationLockLive(home, { heartbeatMs: 1000, _isAlive: () => true }), false);
    // Same host, dead pid, fresh file: not live. Live pid, fresh file: live.
    writeFileSync(migrationLockPath(home), `${new Date().toISOString()} ${DEAD_PID} ${hostId()}\n`);
    equal(migrationLockLive(home, { heartbeatMs: 1000, _isAlive: () => false }), false);
    writeFileSync(migrationLockPath(home), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    equal(migrationLockLive(home, { heartbeatMs: 1000, _isAlive: () => true }), true);

    // Foreign: freshness alone, and the pid is never probed.
    writeFileSync(migrationLockPath(home), `${new Date().toISOString()} ${DEAD_PID} win32:elsewhere\n`);
    let probed = false;
    equal(migrationLockLive(home, { heartbeatMs: 1000, _isAlive: () => { probed = true; return false; } }), true);
    equal(probed, false, "a foreign pid is never probed on this host");
    const old = new Date(Date.now() - 60_000);
    utimesSync(migrationLockPath(home), old, old);
    equal(migrationLockLive(home, { heartbeatMs: 1000 }), false);

    // Pid-less: the lease alone.
    writeFileSync(migrationLockPath(home), "\n");
    equal(migrationLockLive(home, { heartbeatMs: 1000, _hostId: () => "host-a" }), true);
    utimesSync(migrationLockPath(home), old, old);
    equal(migrationLockLive(home, { heartbeatMs: 1000, _hostId: () => "host-a" }), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("migrationLockLive: an unreadable lease is not proof the mover is gone", () => {
  const home = tmp();
  try {
    writeFileSync(migrationLockPath(home), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    // Only the lease refuses to be read; absent is still provably absent.
    const unreadable = (code) => ({
      ...nodeFs,
      readFileSync: (p, ...a) => {
        if (String(p).endsWith(".migrate.lock")) throw Object.assign(new Error(code), { code });
        return nodeFs.readFileSync(p, ...a);
      },
    });
    equal(migrationLockLive(home, { _fs: unreadable("EACCES") }), true, "an unreadable lease may still be the mover");
    equal(migrationLockLive(home, { _fs: unreadable("EBUSY") }), true, "a busy lease may still be the mover");
    rmSync(migrationLockPath(home));
    equal(migrationLockLive(home, { _fs: unreadable("ENOENT") }), false, "ENOENT is proof the lease is absent");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("claimMigrationLock: the canonical lease is published complete, never pid-less", () => {
  const home = tmp();
  try {
    const linked = [];
    const _fs = {
      ...nodeFs,
      linkSync: (from, to) => {
        linked.push({ to, line: nodeFs.readFileSync(from, "utf8").trim() });
        return nodeFs.linkSync(from, to);
      },
    };
    const claim = claimMigrationLock(home, { _fs });
    ok(claim);
    const published = linked.find((row) => row.to === migrationLockPath(home));
    ok(published, "the lease reaches the canonical path through the shared publisher");
    ok(/^\S+ \d+ \S+$/.test(published.line), `the published lease already holds its owner: ${published.line}`);
    equal(claim.ino, nodeFs.statSync(migrationLockPath(home)).ino);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("claimMigrationLock: a live lease refuses untouched; a dead lease is taken over", () => {
  const home = tmp();
  try {
    writeFileSync(migrationLockPath(home), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    const before = readMigrationLock(home);
    equal(claimMigrationLock(home, { _isAlive: () => true }), null);
    equal(readMigrationLock(home).ino, before.ino, "the live lease is untouched");

    rmSync(migrationLockPath(home));
    oldMigrationLock(home, { pid: DEAD_PID, host: hostId(), ageMs: 60_000 });
    const claim = claimMigrationLock(home, { _isAlive: () => false });
    ok(claim && typeof claim.path === "string", "the dead lease is cleared and claimed");
    const now = readMigrationLock(home);
    equal(now.pid, process.pid);
    equal(now.host, hostId());
    equal(now.line, claim.line);
    equal(now.ino, claim.ino);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("refresh and release: only this claim's inode and line, and release is idempotent", () => {
  const home = tmp();
  try {
    const claim = claimMigrationLock(home);
    const old = new Date(Date.now() - 60_000);
    utimesSync(claim.path, old, old);
    equal(refreshMigrationLock(claim), true);
    ok(Date.now() - readMigrationLock(home).mtimeMs < 5_000, "the lease's mtime advanced");
    equal(readMigrationLock(home).line, claim.line, "the line is never rewritten");

    // A successor replaces the canonical file; the old owner can neither refresh nor release.
    rmSync(claim.path);
    writeFileSync(claim.path, `${new Date().toISOString()} ${process.pid + 1} ${hostId()}\n`);
    const successor = readMigrationLock(home);
    equal(refreshMigrationLock(claim), false);
    equal(readMigrationLock(home).mtimeMs, successor.mtimeMs, "the successor's lease is not touched");
    equal(releaseMigrationLock(claim), false);
    ok(existsSync(claim.path), "the successor's lease survives the displaced owner's release");

    // The owner's own release removes only itself, and a second call is a no-op.
    rmSync(claim.path);
    const own = claimMigrationLock(home);
    equal(releaseMigrationLock(own), true);
    equal(existsSync(migrationLockPath(home)), false);
    equal(releaseMigrationLock(own), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("refresher: a blocked main thread keeps the lease fresh", () => {
  const home = tmp();
  try {
    const heartbeatMs = 120;
    const claim = claimMigrationLock(home, { heartbeatMs });
    const refresher = startLeaseRefresher(claim, { heartbeatMs });
    try {
      // The main thread is synchronously blocked, as it is inside a 60 s spawnSync git call.
      const cell = new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(cell, 0, 0, 500);
      const age = Date.now() - readMigrationLock(home).mtimeMs;
      ok(age < heartbeatMs * 3, `the lease stayed fresh through the block: age ${age} ms`);
      equal(migrationLockLive(home, { heartbeatMs }), true);
    } finally { refresher.stop(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("refresher: reports loss and never touches a reclaimed path", async () => {
  const home = tmp();
  const claim = claimMigrationLock(home, { heartbeatMs: 120 });
  const refresher = startLeaseRefresher(claim, { heartbeatMs: 120 });
  try {
    await delay(60);
    rmSync(claim.path);
    writeFileSync(claim.path, `${new Date().toISOString()} ${process.pid + 1} ${hostId()}\n`);
    const successor = readMigrationLock(home);
    ok(await waitUntil(() => refresher.lost(), 2000), "the worker proves it lost the inode/line");
    const now = readMigrationLock(home);
    equal(now.line, successor.line);
    equal(now.ino, successor.ino);
    equal(now.mtimeMs, successor.mtimeMs, "the stale worker never refreshes the winner's lease");
  } finally { refresher.stop(); rmSync(home, { recursive: true, force: true }); }
});

// ── the mover's engine-liveness rule ─────────────────────────────────────────

test("engineLive: a live owner refuses the move; dead, absent, pid-less and foreign follow the claim rule", () => {
  const dir = tmp();
  try {
    equal(engineLive(dir), false, "no lock is no owner");
    writeLock(dir, process.pid);
    equal(engineLive(dir, { _isAlive: () => true, heartbeatMs: 1000 }), true);
    rmSync(engineLockPath(dir));
    writeLock(dir, DEAD_PID);
    equal(engineLive(dir, { _isAlive: () => false, heartbeatMs: 1000 }), false,
      "a dead pid with no heartbeat is not live");

    writeFileSync(engineLockPath(dir), "");
    equal(engineLive(dir, { heartbeatMs: 1000, _hostId: () => "host-a" }), true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(engineLockPath(dir), old, old);
    equal(engineLive(dir, { heartbeatMs: 1000, _hostId: () => "host-a" }), false);

    writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${DEAD_PID} win32:elsewhere\n`);
    let probed = false;
    equal(engineLive(dir, { heartbeatMs: 1000, _isAlive: () => { probed = true; return false; } }), true,
      "a fresh foreign claim with no heartbeat is still starting up");
    equal(probed, false, "a foreign pid is never probed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

