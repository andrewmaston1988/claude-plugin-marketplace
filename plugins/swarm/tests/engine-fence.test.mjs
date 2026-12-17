import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import {
  mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, statSync, renameSync,
  utimesSync,
} from "node:fs";
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { tmp } from "./helpers/cli-fixture.mjs";
import { DEAD_OWNER, writeMutexLine } from "./helpers/engine-fence-fixture.mjs";
import { claimEngine, readEngineLock, releaseEngine, engineLockPath } from "../src/engine-lock.mjs";
import {
  bindEngineClaim, unbindEngineClaim, assertClaimHeld, withEngineMutation,
  EngineClaimLost, EngineMutationBusy, mutationLockPath,
} from "../src/engine-claim-guard.mjs";
import { hostId } from "../src/wsl/paths.mjs";
// ── claim handles and the per-resultsDir mutation fence ─────────────────────

function claimHandle(dir, { pid = process.pid, host = hostId() } = {}) {
  const line = `${new Date().toISOString()} ${pid} ${host}`;
  writeFileSync(engineLockPath(dir), `${line}\n`);
  return { path: engineLockPath(dir), ino: statSync(engineLockPath(dir)).ino ?? null, line };
}

test("claim handle: claimEngine returns the path, inode and line; release is by that handle", () => {
  const dir = tmp();
  try {
    const first = claimEngine(dir);
    equal(first.ok, true);
    equal(first.claim.path, engineLockPath(dir));
    equal(first.claim.line, readFileSync(first.claim.path, "utf8").trim(), "the handle records the exact line");
    equal(first.claim.ino, statSync(first.claim.path).ino, "the handle records the exact inode");
    releaseEngine(dir, first.claim);
    equal(existsSync(engineLockPath(dir)), false, "the owner's handle releases its own claim");

    const second = claimEngine(dir);
    // A successor genuinely replaces the canonical file: new inode, new line.
    renameSync(engineLockPath(dir), join(dir, "engine.lock.old"));
    const other = claimHandle(dir, { pid: process.pid + 1 });
    releaseEngine(dir, second.claim);
    ok(existsSync(engineLockPath(dir)), "a displaced owner must not release the successor's lock");
    equal(readEngineLock(dir).ino, other.ino);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: a displaced claim writes nothing; a verification that passed still commits its own write", () => {
  const dir = tmp();
  try {
    const claim = claimHandle(dir);
    bindEngineClaim(dir, claim, (c) => readFileSync(c.path, "utf8").trim() === c.line);
    const out = join(dir, "out.txt");
    withEngineMutation(dir, () => writeFileSync(out, "A"));
    equal(readFileSync(out, "utf8"), "A");

    // Displaced between writes: the next write's in-mutex verification throws.
    renameSync(engineLockPath(dir), join(dir, "engine.lock.old"));
    claimHandle(dir, { pid: process.pid + 1 });
    let threw = null;
    try { withEngineMutation(dir, () => writeFileSync(out, "B")); } catch (e) { threw = e; }
    ok(threw instanceof EngineClaimLost, `expected EngineClaimLost, got ${threw}`);
    equal(readFileSync(out, "utf8"), "A", "the displaced engine committed no bytes");
    unbindEngineClaim(dir);
    withEngineMutation(dir, () => writeFileSync(out, "B"));
    equal(readFileSync(out, "utf8"), "B", "unbinding removes the fence");
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: pause fires after the claim re-verification and before the first byte", () => {
  const dir = tmp();
  try {
    const claim = claimHandle(dir);
    bindEngineClaim(dir, claim, (c) => readFileSync(c.path, "utf8").trim() === c.line);
    const calls = [];
    withEngineMutation(dir, () => { calls.push("write"); writeFileSync(join(dir, "out.txt"), "x"); }, {
      _hostId: () => "host-a",
      pause: () => {
        calls.push("pause");
        // Hold the fence far past the lease: age is not evidence the holder is dead, and the
        // contender runs as a distinct host, so the pid probe cannot judge the holder either.
        const ancient = new Date(0);
        utimesSync(mutationLockPath(dir), ancient, ancient);
        let refused = null;
        try {
          claimEngine(dir, { _isAlive: () => true, _hostId: () => "other-host", _mutationWaitMs: 20 });
        } catch (e) { refused = e; }
        ok(refused instanceof EngineMutationBusy, `a foreign contender must wait/refuse, got ${refused}`);
        equal(readEngineLock(dir).ino, claim.ino, "the owner's claim is still canonical during its write");

        let sameHost = null;
        try {
          claimEngine(dir, { _isAlive: () => true, _hostId: () => "host-a", _mutationWaitMs: 20 });
        } catch (e) { sameHost = e; }
        ok(sameHost instanceof EngineMutationBusy, `a live same-host holder is never broken on age: ${sameHost}`);
      },
    });
    deepEqual(calls, ["pause", "write"], "the pause runs after verification, before the write");
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: a contended mutex waits its whole waitMs, not 64 short attempts", () => {
  const dir = tmp();
  try {
    writeMutexLine(dir, { pid: process.pid, host: "host-a", ageMs: 0 });
    const started = Date.now();
    let busy = null;
    try { withEngineMutation(dir, () => {}, { _hostId: () => "host-a", _isAlive: () => true, waitMs: 800 }); } catch (e) { busy = e; }
    const elapsed = Date.now() - started;
    ok(busy instanceof EngineMutationBusy, "the held mutex refuses");
    ok(elapsed >= 750, `the contender waited its ${800} ms bound, not 64 short attempts (${elapsed} ms)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: the mutex is a hard lock — age, a foreign host and a pid-less line never break it", () => {
  const dir = tmp();
  try {
    // Same host, pid alive, old enough to look abandoned: never broken.
    writeMutexLine(dir, { pid: process.pid, host: "host-a" });
    let busy = null;
    try {
      withEngineMutation(dir, () => {}, { _hostId: () => "host-a", _isAlive: () => true, waitMs: 20 });
    } catch (e) { busy = e; }
    ok(busy instanceof EngineMutationBusy, `age alone must not break the mutex: ${busy}`);
    ok(busy.message.includes(mutationLockPath(dir)) && /delete/.test(busy.message),
      `the refusal names the lock and its manual recovery: ${busy.message}`);

    // Foreign host, provably dead pid: the probe cannot see another host, so never broken.
    rmSync(mutationLockPath(dir), { force: true });
    writeMutexLine(dir, { pid: DEAD_OWNER, host: "other-host" });
    busy = null;
    try {
      withEngineMutation(dir, () => {}, { _hostId: () => "host-a", _isAlive: () => false, waitMs: 20 });
    } catch (e) { busy = e; }
    ok(busy instanceof EngineMutationBusy, "a foreign mutex is never broken");

    // A line with content but no parseable pid proves nothing, so it is never broken.
    rmSync(mutationLockPath(dir), { force: true });
    writeMutexLine(dir, { line: "not a complete owner line\n", ageMs: 60_000 });
    busy = null;
    try {
      withEngineMutation(dir, () => {}, { _hostId: () => "host-a", _isAlive: () => false, waitMs: 20 });
    } catch (e) { busy = e; }
    ok(busy instanceof EngineMutationBusy, "an unprovable mutex line is never broken");

    // Same host, pid provably dead: the one proof that resumes the fence.
    rmSync(mutationLockPath(dir), { force: true });
    writeMutexLine(dir, { pid: DEAD_OWNER, host: "host-a" });
    let ran = false;
    withEngineMutation(dir, () => { ran = true; }, { _hostId: () => "host-a", _isAlive: () => false, waitMs: 50 });
    equal(ran, true, "a dead same-host mutex is broken and the write proceeds");
    equal(existsSync(mutationLockPath(dir)), false, "the breaker releases the mutex it took over");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: a volume that refuses hard links still takes the mutex exactly once", () => {
  const dir = tmp();
  try {
    const noLinks = {
      ...nodeFs,
      linkSync: () => { throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" }); },
    };
    let ran = false;
    let contended = null;
    withEngineMutation(dir, () => {
      ran = true;
      try {
        withEngineMutation(dir, () => {}, {
          fs: noLinks, waitMs: 20, reentrant: false, _hostId: () => "host-a",
        });
      } catch (e) { contended = e; }
    }, { fs: noLinks, _hostId: () => "host-a" });
    equal(ran, true, "the exclusive-create fallback publishes the owner line");
    ok(contended instanceof EngineMutationBusy, `the fallback is still one winner: ${contended}`);
    equal(existsSync(mutationLockPath(dir)), false, "its own published inode is released");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: an unrestorable takeover refuses instead of claiming past a displaced writer", () => {
  const dir = tmp();
  try {
    const lockPath = mutationLockPath(dir);
    writeMutexLine(dir, { pid: DEAD_OWNER, host: "host-a" });
    const racerLine = `${new Date().toISOString()} ${process.pid} host-a`;
    // What we move is a racer's live claim, not the judged owner; neither link nor the
    // exclusive republish can put it back, and the error clears on the next publish.
    const fs = {
      ...nodeFs,
      renameSync: (from, to) => {
        if (from === lockPath && String(to).includes(".stale-")) {
          nodeFs.unlinkSync(from);
          nodeFs.writeFileSync(from, `${racerLine}\n`);
          return nodeFs.renameSync(from, to);
        }
        return nodeFs.renameSync(from, to);
      },
      linkSync: (from, to) => {
        if (String(from).includes(".stale-")) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return nodeFs.linkSync(from, to);
      },
      openSync: (p, ...a) => {
        if (p === lockPath) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        return nodeFs.openSync(p, ...a);
      },
    };
    let threw = null;
    try {
      withEngineMutation(dir, () => {}, { fs, _hostId: () => "host-a", _isAlive: () => false, waitMs: 100 });
    } catch (e) { threw = e; }
    ok(threw instanceof EngineMutationBusy, `the takeover fails closed, got ${threw?.code ?? threw}`);
    ok(threw.orphanPath?.includes(".stale-"), "the preserved claim's recovery path is reported");
    equal(existsSync(threw.orphanPath), true, "the displaced claim is preserved, not discarded");
    equal(existsSync(lockPath), false, "no contender publishes into the gap the displacement left");

    // The fault clears. A later contender resolves the preserved claim itself, tries the
    // same restore, and refuses again — without publishing a lock of its own, so a refusal
    // can never strand the fence.
    let later = null;
    try {
      withEngineMutation(dir, () => { later = "ran"; }, {
        fs, _hostId: () => "host-a", _isAlive: () => false, waitMs: 20,
      });
    } catch (e) { later = e; }
    ok(later instanceof EngineMutationBusy, `an unresolved restoration refuses every contender: ${later}`);
    ok(later.orphanPath?.includes(".stale-"), "the preserved claim's recovery path is still reported");
    equal(existsSync(lockPath), false, "a refused contender leaves no publication behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A sibling's takeover is in progress for two syscalls. A contender that arrives in that
// window must not read the sibling's private file as a stranded claim: before the fix it
// published its own mutex, then threw, and the fence stayed shut after the caller caught it.
test("fence: a sibling's in-progress takeover is not an unresolved displacement", () => {
  const dir = tmp();
  try {
    const sibling = 4242;
    const lockPath = mutationLockPath(dir);
    // The canonical path is empty because the sibling just renamed it; its private file is
    // the in-progress takeover, and the sibling's pid is alive on this host.
    writeFileSync(`${lockPath}.stale-${sibling}-0`, `${new Date().toISOString()} 777001 host-a\n`);
    let ran = false;
    const _isAlive = (pid) => pid === sibling;
    withEngineMutation(dir, () => { ran = true; }, { _hostId: () => "host-a", _isAlive, waitMs: 50 });
    equal(ran, true, "the contender publishes beside an in-progress takeover");
    equal(existsSync(lockPath), false, "and releases what it published");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A volume without hard links publishes by exclusive create, and a kill between the create
// and the owner write leaves an empty canonical lock. A fresh one is a live publisher's
// window; an old one is a crash, and the mutex must recover with no manual step.
test("fence: an interrupted fallback publication self-heals once the grace window passes", () => {
  const dir = tmp();
  try {
    const lockPath = mutationLockPath(dir);
    writeFileSync(lockPath, "");
    let busy = null;
    try {
      withEngineMutation(dir, () => {}, { _hostId: () => "host-a", waitMs: 20 });
    } catch (e) { busy = e; }
    ok(busy instanceof EngineMutationBusy, "the owner's half-written lock is not stolen inside its window");

    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    let ran = false;
    withEngineMutation(dir, () => { ran = true; }, { _hostId: () => "host-a", waitMs: 50 });
    equal(ran, true, "a crash between create and write self-heals");
    equal(existsSync(lockPath), false, "the recovered mutex is released");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: a mutex publish that fails mid-write leaves no pid-less lock behind", () => {
  const dir = tmp();
  try {
    // The owner line cannot be written at all (ENOSPC): the claim must not leave an empty
    // canonical mutex, which no contender could ever prove dead and reclaim.
    const failing = {
      ...nodeFs,
      writeFileSync: () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); },
      writeSync: () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); },
    };
    let threw = null;
    try { withEngineMutation(dir, () => {}, { fs: failing, _hostId: () => "host-a" }); } catch (e) { threw = e; }
    equal(threw?.code, "ENOSPC", "the publish failure reaches the caller");
    equal(existsSync(mutationLockPath(dir)), false, "no empty owner line is published");

    let ran = false;
    withEngineMutation(dir, () => { ran = true; }, { _hostId: () => "host-a", waitMs: 100 });
    equal(ran, true, "the next contender claims the mutex");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: release is ownership-checked — a replaced mutex file is left alone", () => {
  const dir = tmp();
  try {
    withEngineMutation(dir, () => {
      // Replace before the old file goes: unlink-then-create lets Linux reuse the inode.
      writeFileSync(`${mutationLockPath(dir)}.new`, `${new Date().toISOString()} ${process.pid} host-a\n`);
      renameSync(`${mutationLockPath(dir)}.new`, mutationLockPath(dir));
    }, { _hostId: () => "host-a" });
    ok(existsSync(mutationLockPath(dir)), "the fence must not unlink a mutex whose inode it no longer owns");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("claimEngine: a claim landing between displacement and restore keeps the canonical path", () => {
  const dir = tmp();
  try {
    const old = new Date(Date.now() - 60_000);
    const deadLine = `${new Date().toISOString()} ${DEAD_OWNER} ${hostId()}`;
    writeFileSync(engineLockPath(dir), `${deadLine}\n`);
    utimesSync(engineLockPath(dir), old, old);

    const winnerLine = `${new Date().toISOString()} 777003 ${hostId()}`;
    let winner = null;
    const fs = {
      ...nodeFs,
      renameSync: (from, to) => {
        if (!String(to).includes(".stale-")) return nodeFs.renameSync(from, to);
        nodeFs.renameSync(from, to);
        nodeFs.writeFileSync(to, `${new Date().toISOString()} 777002 ${hostId()}\n`); // racer 1
        nodeFs.writeFileSync(from, `${winnerLine}\n`); // racer 2 takes canonical
        const st = nodeFs.statSync(from);
        winner = { ino: st.ino, mtimeMs: st.mtimeMs, line: winnerLine };
      },
    };
    const r = claimEngine(dir, { _fs: fs, _isAlive: () => false, heartbeatMs: 50 });
    equal(r.ok, false, "the takeover refuses when a newer claim owns the canonical path");
    const now = readEngineLock(dir);
    equal(now.line, winner.line, "racer 2's claim is untouched");
    equal(now.ino, winner.ino);
    equal(now.mtimeMs, winner.mtimeMs);
    ok(!existsSync(`${engineLockPath(dir)}.stale-${process.pid}-0`), "the private file is removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fence: a nested guarded write inherits the held mutex instead of self-deadlocking", () => {
  const dir = tmp();
  try {
    const claim = claimHandle(dir);
    bindEngineClaim(dir, claim, (c) => readFileSync(c.path, "utf8").trim() === c.line);
    const out = join(dir, "nested.txt");
    // `prepareIsolation` holds the fence while `writeTreeRecord` writes; the inner call
    // must run under the same mutex rather than wait on a lock this process already holds.
    withEngineMutation(dir, () => {
      withEngineMutation(dir, () => writeFileSync(out, "nested"));
    }, { waitMs: 50 });
    equal(readFileSync(out, "utf8"), "nested");
    equal(existsSync(mutationLockPath(dir)), false, "the outer call still releases the mutex");
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertClaimHeld: no-op when nothing is bound, throws once a bound claim is displaced", () => {
  const dir = tmp();
  try {
    assertClaimHeld(dir); // no binding: nothing to assert
    const claim = claimHandle(dir);
    bindEngineClaim(dir, claim, () => false);
    let threw = null;
    try { assertClaimHeld(dir); } catch (e) { threw = e; }
    ok(threw instanceof EngineClaimLost, `a false verifier must throw: ${threw}`);
    unbindEngineClaim(dir);
    assertClaimHeld(dir);
  } finally {
    unbindEngineClaim(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});
