import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync, statSync } from "node:fs";
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  claimEngine, releaseEngine, readEngineLock, engineAlive, engineLockPath, lockRefusal,
  verifyEngineClaim,
} from "../src/engine-lock.mjs";
import { touchHeartbeat } from "../src/results.mjs";
import { hostId } from "../src/wsl/paths.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "swarm-lock-"));
const DEAD_PID = 999_999;
const LIVE_PID = 4242;

function writeLock(dir, pid) {
  writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${pid}\n`);
}

// A DIFFERENT inode than the one on disk. A stat inode is a 64-bit file id on Windows and is
// read into a double, so its low bits are gone above 2^53 and `ino + 1` names the very same
// file there — a stale-inode fixture has to step a whole block to be a different inode at all.
const otherIno = (path) => Number(statSync(path, { bigint: true }).ino + 64n);

// A heartbeat whose mtime is well outside `heartbeatMs * 3` — the staleness bound.
function writeStaleHeartbeat(dir, pid) {
  touchHeartbeat(dir, new Date().toISOString(), pid);
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "heartbeat"), old, old);
}

test("claim: the canonical engine.lock is published complete, never pid-less", () => {
  const dir = tmp();
  try {
    const linked = [];
    const _fs = {
      ...nodeFs,
      linkSync: (from, to) => {
        linked.push({ to, line: nodeFs.readFileSync(from, "utf8").trim() });
        return nodeFs.linkSync(from, to);
      },
    };
    const r = claimEngine(dir, { _fs });
    equal(r.ok, true);
    const published = linked.find((row) => row.to === engineLockPath(dir));
    ok(published, "the claim reaches the canonical path through the shared publisher");
    ok(/^\S+ \d+ \S+$/.test(published.line), `the published file already holds its owner: ${published.line}`);
    equal(r.claim.ino, statSync(engineLockPath(dir)).ino, "the handle records the published inode");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The fallback path a link-refusing volume takes: one exclusive create, then the owner
// line on the same handle. The canonical lock is complete here too, so a contender never
// sees a claim without its owner.
test("claim: on a volume that refuses hard links the canonical lock is still published complete", () => {
  const dir = tmp();
  try {
    const noLinks = {
      ...nodeFs,
      linkSync: () => { throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" }); },
    };
    const r = claimEngine(dir, { _fs: noLinks });
    equal(r.ok, true, "the fallback claims the dir");
    const line = readFileSync(engineLockPath(dir), "utf8").trim();
    ok(/^\S+ \d+ \S+$/.test(line), `the fallback publishes the complete owner line: ${line}`);
    equal(r.claim.ino, statSync(engineLockPath(dir)).ino, "the handle records the published inode");
    releaseEngine(dir, r.claim, { _fs: noLinks });
    equal(existsSync(engineLockPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: a fresh claim on an empty dir wins and records this pid", () => {
  const dir = tmp();
  try {
    const r = claimEngine(dir);
    equal(r.ok, true);
    equal(r.pid, process.pid);
    equal(readEngineLock(dir).pid, process.pid, "the lock line must carry the owner pid, so a refusal can name it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: a live owner is refused, and the refusal carries its pid", () => {
  const dir = tmp();
  try {
    writeLock(dir, LIVE_PID);
    const r = claimEngine(dir, { _isAlive: () => true, heartbeatMs: 50 });
    equal(r.ok, false);
    equal(r.pid, LIVE_PID);
    equal(readEngineLock(dir).pid, LIVE_PID, "a refused claim must leave the owner's lock alone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: a live owner is refused even when the heartbeat has gone stale", () => {
  const dir = tmp();
  try {
    writeLock(dir, LIVE_PID);
    writeStaleHeartbeat(dir, LIVE_PID);
    const r = claimEngine(dir, { _isAlive: () => true, heartbeatMs: 50 });
    equal(r.ok, false);
    equal(r.pid, LIVE_PID);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: a dead owner with no heartbeat is taken over — a crash needs no manual cleanup", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    const r = claimEngine(dir, { _isAlive: () => false, heartbeatMs: 50 });
    equal(r.ok, true);
    equal(readEngineLock(dir).pid, process.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: a dead pid with a fresh heartbeat is refused", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    touchHeartbeat(dir, new Date().toISOString(), DEAD_PID);
    const r = claimEngine(dir, { _isAlive: () => false, heartbeatMs: 5000 });
    equal(r.ok, false);
    equal(r.pid, DEAD_PID);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: a dead pid whose heartbeat has gone stale is taken over too", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    writeStaleHeartbeat(dir, DEAD_PID);
    const r = claimEngine(dir, { _isAlive: () => false, heartbeatMs: 50 });
    equal(r.ok, true);
    equal(readEngineLock(dir).pid, process.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claim: an unreadable lock is refused rather than stolen", () => {
  const dir = tmp();
  try {
    writeFileSync(engineLockPath(dir), "unreadable\n");
    // Every other path (the mutation mutex included) is the real filesystem; only the
    // canonical engine.lock refuses to be read, so it cannot be judged dead.
    const _fs = {
      mkdirSync: (...a) => nodeFs.mkdirSync(...a),
      openSync: (...a) => nodeFs.openSync(...a),
      closeSync: (fd) => nodeFs.closeSync(fd),
      writeSync: (fd, data) => nodeFs.writeSync(fd, data),
      writeFileSync: (...a) => nodeFs.writeFileSync(...a),
      fstatSync: (...a) => nodeFs.fstatSync(...a),
      statSync: (...a) => nodeFs.statSync(...a),
      renameSync: (...a) => nodeFs.renameSync(...a),
      unlinkSync: (...a) => nodeFs.unlinkSync(...a),
      linkSync: (...a) => nodeFs.linkSync(...a),
      utimesSync: (...a) => nodeFs.utimesSync(...a),
      readFileSync: (p, ...a) => {
        if (String(p).endsWith("engine.lock")) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return nodeFs.readFileSync(p, ...a);
      },
    };
    const r = claimEngine(dir, { _fs });
    equal(r.ok, false);
    equal(r.pid, null, "nothing to name, so the refusal falls back to the generic wording");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The owner sits in this state between `openSync(...,"wx")` and `writeSync` — a live
// engine with no pid on disk yet and no heartbeat either. Judging it by the pid alone
// reads "no owner" and steals it.
test("claim: a lock with no pid yet (owner between create and write) is refused", () => {
  const dir = tmp();
  try {
    writeFileSync(engineLockPath(dir), "");
    const r = claimEngine(dir, { heartbeatMs: 50 });
    equal(r.ok, false, "a live owner's half-written lock must not be stolen");
    equal(readFileSync(engineLockPath(dir), "utf8"), "", "the owner's lock is left alone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The other half of that row: a crash between create and write leaves the same empty
// file behind forever, so refusing on emptiness alone would strand the resultsDir.
test("claim: an empty lock left by a crash is taken over once it is old enough", () => {
  const dir = tmp();
  try {
    const p = engineLockPath(dir);
    writeFileSync(p, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(p, old, old);
    const r = claimEngine(dir, { heartbeatMs: 50 });
    equal(r.ok, true, "a crash between create and write must self-heal, with no manual step");
    equal(readEngineLock(dir).pid, process.pid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The heartbeat is this process's tick, not a fact about the lock's owner. A resultsDir
// that already had a completed run carries the previous engine's recent heartbeat, which
// says nothing about the crashed owner recorded in the lock.
test("claim: a recent heartbeat from a different pid is not evidence the owner is alive", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    touchHeartbeat(dir, new Date().toISOString(), LIVE_PID);
    const r = claimEngine(dir, { _isAlive: () => false, heartbeatMs: 5000 });
    equal(r.ok, true, "another run's heartbeat must not refuse the takeover");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Created directories are what the mkdir actually made, never what a failed inspection
// guessed. An EBUSY on an existing empty `runs/` used to list it as missing, which put an
// operator directory on the rollback allowlist.
test("claim: a failed stat on an existing ancestor never adds it to the created chain", () => {
  const home = tmp();
  try {
    const resultsRoot = join(home, "runs");
    mkdirSync(resultsRoot);
    const _fs = {
      ...nodeFs,
      statSync: (p, ...a) => {
        if (p === resultsRoot) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return nodeFs.statSync(p, ...a);
      },
    };
    const r = claimEngine(join(resultsRoot, "P", "X"), { _fs });
    equal(r.ok, true);
    ok(!r.created.includes(resultsRoot), `an uninspectable ancestor stays off the allowlist: ${r.created.join(", ")}`);
    equal(r.created.some((p) => p.endsWith(join("P", "X"))), true, "the dirs it did create are recorded");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("release: only the exact inode and line may clear the lock", () => {
  const dir = tmp();
  try {
    writeLock(dir, LIVE_PID);
    const line = readFileSync(engineLockPath(dir), "utf8").trim();
    const ino = statSync(engineLockPath(dir)).ino;
    releaseEngine(dir, { path: engineLockPath(dir), ino, line: `${line} (wrong)` });
    equal(readEngineLock(dir)?.pid, LIVE_PID, "a non-owner's release must leave the lock alone");
    releaseEngine(dir, { path: engineLockPath(dir), ino: otherIno(engineLockPath(dir)), line });
    equal(readEngineLock(dir)?.pid, LIVE_PID, "a stale inode must not release the successor's lock");
    releaseEngine(dir, { path: engineLockPath(dir), ino, line });
    equal(existsSync(engineLockPath(dir)), false, "the owner's handle release removes it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release: removes the lock, and is a no-op when there is none", () => {
  const dir = tmp();
  try {
    const { claim } = claimEngine(dir);
    ok(existsSync(engineLockPath(dir)), "a claimed dir holds a lock");
    releaseEngine(dir, claim);
    equal(existsSync(engineLockPath(dir)), false);
    releaseEngine(dir, claim); // idempotent: a second release must not throw
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lockRefusal: carries no CLI prefix of its own, so the operator reads `swarm: ` once", () => {
  const msg = lockRefusal("/tmp/out", LIVE_PID, "asking");
  ok(!/^swarm: /.test(msg), `the CLI adds the prefix; the message must not carry it: ${msg}`);
  ok(/already has a live engine/.test(msg) && msg.includes(`pid ${LIVE_PID}`), msg);
});

test("engineAlive: ESRCH is gone, EPERM is alive — the process exists, we just may not signal it", () => {
  const esrch = () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); };
  const eperm = () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); };
  equal(engineAlive(1234, esrch), false);
  equal(engineAlive(1234, eperm), true, "taking over an unsignalable owner is the unsafe direction");
  equal(engineAlive(null, eperm), false, "no pid to probe is no owner");
});

test("engineAlive: the real probe reads a exited process as gone and this one as alive", () => {
  const child = spawnSync(process.execPath, ["-e", ""]);
  equal(engineAlive(child.pid), false, "a pid whose process has exited must read as dead");
  equal(engineAlive(process.pid), true);
});

test("verifyEngineClaim: matches the canonical inode and line, and nothing else", () => {
  const dir = tmp();
  try {
    writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    const claim = {
      path: engineLockPath(dir), line: readFileSync(engineLockPath(dir), "utf8").trim(),
      ino: statSync(engineLockPath(dir)).ino,
    };
    equal(verifyEngineClaim(claim), true);
    equal(verifyEngineClaim({ ...claim, line: `${claim.line} x` }), false);
    equal(verifyEngineClaim({ ...claim, ino: otherIno(claim.path) }), false);
    rmSync(engineLockPath(dir));
    equal(verifyEngineClaim(claim), false, "a removed claim is not held");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

