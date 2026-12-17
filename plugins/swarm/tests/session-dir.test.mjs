// The session-directory mapping and its per-session write lock: one deterministic,
// filesystem-safe name for every payload id, one lock the session writers and the
// SessionStart sweep contend on, and a lock that may only be broken by proving its
// holder cannot resume.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, notEqual, ok, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join, sep } from "node:path";
import { swarmTempDir } from "../src/temp-dir.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { restoreLockClaim } from "../src/lock-file.mjs";
import {
  legacyTouchedPath,
  releaseSessionLock,
  sessionDir,
  sessionDirName,
  sessionLockPath,
  trySessionLock,
  withSessionWrite,
} from "../src/session-dir.mjs";

const ENCODED = /^s[0-9a-f]{32}$/;

function home(t) {
  const dir = swarmTempDir("session-dir-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function agedLock(h, id, { pid, host, ageMs = 10 * 60_000, mtimeAgeMs = ageMs, line } = {}) {
  const p = sessionLockPath(h, id);
  fs.mkdirSync(dirname(p), { recursive: true });
  const when = new Date(Date.now() - ageMs).toISOString();
  fs.writeFileSync(p, line ?? `${when} ${pid} ${host}\n`);
  const old = new Date(Date.now() - mtimeAgeMs);
  fs.utimesSync(p, old, old);
  return p;
}

// Every payload id — including the Antigravity adapter's unchecked conversationId — is
// hashed to one fixed-shape name, so no id can contain a separator, climb out of
// `.sessions/`, name a Windows device, or collide by case.
test("sessionDirName encodes every id as one safe, case-preserving directory name", () => {
  const expected = "s" + createHash("sha256").update("ABC").digest("hex").slice(0, 32);
  equal(sessionDirName("ABC"), expected);
  ok(ENCODED.test(sessionDirName("ABC")), sessionDirName("ABC"));
  equal(sessionDirName("ABC"), sessionDirName("ABC"));
  notEqual(sessionDirName("ABC"), sessionDirName("abc"), "case-distinct ids must stay distinct on a case-insensitive volume");
  for (const id of ["CON", "PRN", "AUX", "NUL", "COM1", "LPT9"]) {
    ok(ENCODED.test(sessionDirName(id)), `${id} must not name a device`);
    notEqual(sessionDirName(id).toUpperCase(), id);
  }
  for (const id of ["../../escape", "a/b", "..", "C:\\temp\\x", "s" + "a".repeat(32)]) {
    const name = sessionDirName(id);
    ok(ENCODED.test(name), `${id} -> ${name}`);
    ok(!name.includes("/") && !name.includes("\\") && !name.includes(".."), `${id} cannot escape its parent`);
  }
});

test("sessionDir and sessionLockPath sit under the home, never from the raw id", (t) => {
  const h = home(t);
  equal(sessionDir(h, "a/b"), join(h, ".sessions", sessionDirName("a/b")));
  equal(sessionLockPath(h, "a/b"), join(h, ".sessions", ".locks", sessionDirName("a/b") + ".lock"));
  // The lock is a sibling of the directory it protects, never a child: creating and
  // unlinking a child would refresh the parent's mtime, which is the sweep's clock.
  ok(!sessionLockPath(h, "a/b").startsWith(sessionDir(h, "a/b") + sep));
  equal(dirname(sessionDir(h, "../../escape")), join(h, ".sessions"));
  equal(dirname(sessionLockPath(h, "../../escape")), join(h, ".sessions", ".locks"));
  // The pre-upgrade root name used the raw id; a separator-bearing id never named a file there.
  equal(legacyTouchedPath(h, "sess-1"), join(h, ".port-touched-sess-1"));
  equal(legacyTouchedPath(h, "../../escape"), null);
});

// The sweep reads the encoded child name off disk and calls trySessionLock with it; the
// writer holds a raw id. Both must land on one file, and no lock may carry a raw id.
test("trySessionLock claims one lock named from the encoded directory", (t) => {
  const h = home(t);
  for (const id of ["../../escape", "s" + "0".repeat(32), "a/b"]) {
    const encoded = sessionDirName(id);
    const claim = trySessionLock(h, encoded);
    ok(claim, `${id} should take a free lock`);
    equal(claim.path, sessionLockPath(h, id));
    equal(fs.existsSync(sessionLockPath(h, id)), true);
    const line = fs.readFileSync(claim.path, "utf8").trim();
    const [iso, pid, ...host] = line.split(" ");
    equal(pid, String(process.pid));
    ok(!Number.isNaN(Date.parse(iso)), iso);
    ok(host.join(" ").length > 0, "the lock line carries the host token");
    equal(fs.existsSync(sessionDir(h, id)), false, "claiming never creates the session directory");
    equal(trySessionLock(h, encoded), null, "a held lock is not taken twice");
    deepEqual(fs.readdirSync(join(h, ".sessions", ".locks")), [encoded + ".lock"],
      "no temp file and no raw-id name remain");
    equal(releaseSessionLock(claim), true);
    equal(fs.existsSync(claim.path), false);
  }
  throws(() => trySessionLock(h, "../../escape"), /encoded|session directory name/,
    "a raw id can never become a lock filename");
});

test("withSessionWrite holds the lock across its write and releases it afterwards", (t) => {
  const h = home(t);
  const id = "sess-write";
  const dir = sessionDir(h, id);
  let ran = 0;
  let sawLock = false;
  const written = withSessionWrite(h, id, () => {
    ran += 1;
    sawLock = fs.existsSync(sessionLockPath(h, id));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(join(dir, "skill-ack"), "1");
  }, { waitMs: 0 });
  equal(written, true);
  equal(ran, 1);
  equal(sawLock, true);
  equal(fs.existsSync(sessionLockPath(h, id)), false, "the lock is released after the write");
  equal(fs.readFileSync(join(dir, "skill-ack"), "utf8"), "1");
});

test("withSessionWrite never creates the session directory itself", (t) => {
  const h = home(t);
  const id = "sess-empty";
  equal(withSessionWrite(h, id, () => {}, { waitMs: 0 }), true);
  equal(fs.existsSync(sessionDir(h, id)), false, "the caller mkdirs under the lock, not the helper");
});

test("withSessionWrite skips the write when a peer outlasts the bounded wait", (t) => {
  const h = home(t);
  const id = "sess-held";
  const held = trySessionLock(h, sessionDirName(id));
  ok(held);
  let ran = false;
  equal(withSessionWrite(h, id, () => { ran = true; }, { waitMs: 30 }), false);
  equal(ran, false, "a hung peer skips the append rather than writing unlocked");
  ok(fs.existsSync(held.path), "the peer's lock survives the skipped write");
  equal(releaseSessionLock(held), true);
});

// The inspect-then-delete window closes because the writer claims the lock before it
// mkdirs: with the sweep holding the lock across stat+rm, the writer waits, the sweep
// releases, and only then does the writer reclaim and recreate the directory.
test("one injected fs observes the sweep's release before the writer reclaims and recreates", (t) => {
  const h = home(t);
  const id = "sess-race";
  const dir = sessionDir(h, id);
  const lockPath = sessionLockPath(h, id);
  const trace = [];

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "port-touched"), "stale\n");
  const sweep = trySessionLock(h, sessionDirName(id));
  ok(sweep);
  trace.push("sweep-claim");

  let contended = false;
  let fired = false;
  const stub = {
    ...fs,
    linkSync(a, b) {
      try {
        const result = fs.linkSync(a, b);
        trace.push("writer-reclaim");
        return result;
      } catch (e) {
        if (e?.code === "EEXIST") {
          contended = true;
          trace.push("writer-waits");
        }
        throw e;
      }
    },
    readFileSync(p, enc) {
      if (p === lockPath && contended && !fired) {
        fired = true;
        trace.push("sweep-stat");
        fs.statSync(dir);
        trace.push("sweep-rm");
        fs.rmSync(dir, { recursive: true, force: true });
        releaseSessionLock(sweep);
        trace.push("sweep-release");
      }
      return fs.readFileSync(p, enc);
    },
  };

  const written = withSessionWrite(h, id, () => {
    trace.push("writer-mkdir");
    fs.mkdirSync(dir, { recursive: true });
    trace.push("writer-append");
    fs.appendFileSync(join(dir, "port-touched"), "swarm/x\n");
    trace.push("writer-stat");
    fs.statSync(join(dir, "port-touched"));
  }, { fs: stub, waitMs: 500 });
  trace.push("writer-release");

  equal(written, true);
  deepEqual(trace, [
    "sweep-claim",
    "writer-waits",
    "sweep-stat",
    "sweep-rm",
    "sweep-release",
    "writer-reclaim",
    "writer-mkdir",
    "writer-append",
    "writer-stat",
    "writer-release",
  ]);
  equal(fs.readFileSync(join(dir, "port-touched"), "utf8"), "swarm/x\n",
    "the writer recreates the swept directory and its append survives");
});

// Release is ownership-checked: only the exact inode + line the writer claimed is
// unlinked, so a writer resuming after a takeover leaves the new holder's lock alone.
test("releaseSessionLock unlinks only the exact lock it claimed", (t) => {
  const h = home(t);
  const id = "sess-release";
  const claim = trySessionLock(h, sessionDirName(id));
  ok(claim);
  const foreign = `${new Date().toISOString()} 999 other:host\n`;

  fs.writeFileSync(claim.path, foreign);
  equal(releaseSessionLock(claim), false, "a rewritten lock line is not ours");
  equal(fs.readFileSync(claim.path, "utf8"), foreign);

  // Write the replacement before the old file goes: unlink-then-create lets Linux hand
  // back the freed inode number, which would make the "new" file ours again.
  fs.writeFileSync(`${claim.path}.new`, claim.line);
  fs.renameSync(`${claim.path}.new`, claim.path);
  equal(releaseSessionLock(claim), false, "a new inode with our line is not ours");
  ok(fs.existsSync(claim.path));

  const fresh = { path: claim.path, ino: fs.statSync(claim.path).ino, line: claim.line };
  equal(releaseSessionLock(fresh), true);

  equal(releaseSessionLock(null), false);
});

test("a writer displaced after its claim neither writes nor unlinks the new holder", (t) => {
  const h = home(t);
  const id = "sess-displaced";
  const lockPath = sessionLockPath(h, id);
  const newLine = `${new Date().toISOString()} 888 other:host\n`;
  let linked = false;
  let displaced = false;
  let ran = false;

  const stub = {
    ...fs,
    linkSync(a, b) {
      const result = fs.linkSync(a, b);
      linked = true;
      return result;
    },
    readFileSync(p, enc) {
      if (p === lockPath && linked && !displaced) {
        displaced = true;
        fs.unlinkSync(lockPath);
        fs.writeFileSync(lockPath, newLine);
      }
      return fs.readFileSync(p, enc);
    },
  };

  equal(withSessionWrite(h, id, () => { ran = true; }, { fs: stub, waitMs: 0 }), false);
  equal(ran, false, "the pre-append handle check stops the write");
  equal(fs.readFileSync(lockPath, "utf8"), newLine, "the displaced writer leaves the new lock intact");
});

test("an aged session lock is broken only when its same-host holder is proven dead", (t) => {
  const self = "test:host";
  const opts = (alive) => ({ _hostId: () => self, _isAlive: () => alive });

  // A suspended writer's pid is alive: age alone never breaks the lock.
  {
    const h = home(t);
    const id = "live";
    const p = agedLock(h, id, { pid: 4242, host: self });
    equal(trySessionLock(h, sessionDirName(id), opts(true)), null);
    equal(fs.readFileSync(p, "utf8").trim().split(" ")[1], "4242");
  }

  // A foreign host's pid proves nothing here: never broken, even when it looks dead.
  {
    const h = home(t);
    const id = "foreign";
    const p = agedLock(h, id, { pid: 4242, host: "other:host" });
    equal(trySessionLock(h, sessionDirName(id), opts(false)), null);
    ok(fs.existsSync(p));
  }

  // An unparseable pid and a missing host token are equally unprovable.
  {
    const h = home(t);
    const id = "unprovable";
    agedLock(h, id, { pid: "not-a-pid", host: self });
    equal(trySessionLock(h, sessionDirName(id), opts(false)), null);
  }
  {
    const h = home(t);
    const id = "nohost";
    agedLock(h, id, { line: `${new Date(Date.now() - 600_000).toISOString()} 4242\n` });
    equal(trySessionLock(h, sessionDirName(id), opts(false)), null);
  }

  // The real default probe: this process is alive, so a same-host aged lock is kept.
  {
    const h = home(t);
    const id = "this-process";
    agedLock(h, id, { pid: process.pid, host: hostId() });
    equal(trySessionLock(h, sessionDirName(id)), null);
  }

  // A fresh lock is never stale, whatever the pid probe says.
  {
    const h = home(t);
    const id = "fresh";
    agedLock(h, id, { pid: 4243, host: self, ageMs: 0, mtimeAgeMs: 0 });
    equal(trySessionLock(h, sessionDirName(id), opts(false)), null);
  }

  // Aged, same host, proven dead: taken over by the rename/prove-inode/unlink shape.
  {
    const h = home(t);
    const id = "dead";
    agedLock(h, id, { pid: 4244, host: self });
    const claim = trySessionLock(h, sessionDirName(id), opts(false));
    ok(claim, "a proven-dead aged lock is taken over");
    const line = fs.readFileSync(claim.path, "utf8").trim();
    equal(line.split(" ")[1], String(process.pid));
    ok(line.endsWith(self));
    equal(releaseSessionLock(claim), true);
  }
});

// A volume that refuses hard links publishes by exclusive create; a kill between that
// create and the owner write leaves an empty canonical lock. Fresh, it is a live writer's
// window; old, it is a crash and the next claimant must recover it with no manual step.
test("an interrupted fallback session lock self-heals once the grace window passes", (t) => {
  const h = home(t);
  const id = "sess-torn";
  const p = sessionLockPath(h, id);
  fs.mkdirSync(dirname(p), { recursive: true });
  fs.writeFileSync(p, "");
  equal(trySessionLock(h, sessionDirName(id)), null, "the half-written lock is not stolen inside its window");
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(p, old, old);
  const claim = trySessionLock(h, sessionDirName(id));
  ok(claim, "a crash between create and write self-heals");
  equal(releaseSessionLock(claim), true);
});

// The claim's identity is the file it published, not a second look at the canonical path: one
// transient stat after publication would otherwise leave the writer with no inode, so it
// skips its own write and leaves a lock nobody can release.
test("a transient stat after publication keeps the writer's own handle", (t) => {
  const h = home(t);
  const id = "sess-stat";
  const lockPath = sessionLockPath(h, id);
  let canonicalStats = 0;
  const stub = {
    ...fs,
    statSync(p, ...a) {
      if (p === lockPath && canonicalStats++ === 0) {
        throw Object.assign(new Error("transient"), { code: "EBUSY" });
      }
      return fs.statSync(p, ...a);
    },
  };
  let ran = false;
  equal(withSessionWrite(h, id, () => { ran = true; }, { fs: stub, waitMs: 0 }), true);
  equal(ran, true, "the published identity survives the failed stat");
  equal(fs.existsSync(lockPath), false, "the writer releases the very lock it published");
});

// A share that refuses hard links cannot restore a displaced claim by link; the exclusive
// republish gives the canonical path the same line in a new inode. The displaced writer's
// handle must then match nothing (fail closed) while the live line still blocks contenders.
test("a republished displaced claim never matches the displaced writer's handle", (t) => {
  const h = home(t);
  const id = "sess-republish";
  const lockPath = sessionLockPath(h, id);
  const self = "test:host";
  const line = `${new Date().toISOString()} 1111 ${self}`;
  fs.mkdirSync(dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, `${line}\n`);
  const displaced = { path: lockPath, ino: fs.statSync(lockPath).ino, line };
  const stalePath = `${lockPath}.stale-${process.pid}-0`;
  fs.renameSync(lockPath, stalePath);

  const noLinks = {
    ...fs,
    linkSync: () => { throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" }); },
  };
  equal(restoreLockClaim(stalePath, lockPath, { fs: noLinks, line }), "republished");
  equal(fs.readFileSync(lockPath, "utf8"), `${line}\n`, "the displaced line is back at the canonical path");
  equal(releaseSessionLock(displaced), false, "the displaced handle no longer owns the republished inode");
  ok(fs.existsSync(lockPath), "its live line still blocks a third contender");
  equal(releaseSessionLock({ path: lockPath, ino: fs.statSync(lockPath).ino, line }), true);
});

// The same volume must still give the session writer one winner, not an unacquirable lock.
test("a volume without hard links still claims and releases one session lock", (t) => {
  const h = home(t);
  const id = "sess-nolinks";
  const noLinks = {
    ...fs,
    linkSync: () => { throw Object.assign(new Error("hard links unsupported"), { code: "EPERM" }); },
  };
  const hold = trySessionLock(h, sessionDirName(id), { fs: noLinks });
  ok(hold, "the exclusive-create fallback acquires the lock");
  equal(trySessionLock(h, sessionDirName(id), { fs: noLinks }), null, "a held fallback lock is not taken twice");
  equal(releaseSessionLock(hold, { fs: noLinks }), true);

  let ran = false;
  equal(withSessionWrite(h, id, () => { ran = true; }, { fs: noLinks, waitMs: 0 }), true);
  equal(ran, true);
  equal(fs.existsSync(sessionLockPath(h, id)), false, "the fallback lock is released after the write");
});

// The sweep's clock is the session directory's mtime; the lock lives outside it, so
// neither claiming nor releasing can refresh the very clock the sweep is inspecting.
test("taking and releasing the lock never refreshes the session directory's clock", (t) => {
  const h = home(t);
  const id = "sess-mtime";
  const dir = sessionDir(h, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(join(dir, "skill-ack"), "1");
  const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(dir, old, old);
  const before = fs.statSync(dir).mtimeMs;

  const claim = trySessionLock(h, sessionDirName(id));
  ok(claim);
  ok(!claim.path.startsWith(dir + sep), "the lock is never inside the measured directory");
  equal(releaseSessionLock(claim), true);

  equal(fs.statSync(dir).mtimeMs, before);
});

// A takeover that loses the proof must restore the displaced file with a no-replace
// `linkSync`, never a rename back: a rename replaces whatever a third contender has just
// claimed at the canonical path, admitting two holders.
test("a takeover that cannot prove its lock restores it without replacing a racer's claim", (t) => {
  const h = home(t);
  const id = "sess-restore";
  const self = "test:host";
  const p = agedLock(h, id, { pid: 4244, host: self });
  const lineA = `${new Date().toISOString()} 1111 ${self}\n`;
  const lineB = `${new Date().toISOString()} 2222 ${self}\n`;
  let phase = 0;
  const stub = {
    ...fs,
    linkSync(a, b) {
      if (a.includes(".stale-") && b === p) fs.writeFileSync(p, lineB);
      return fs.linkSync(a, b);
    },
    renameSync(a, b) {
      if (a === p && b.includes(".stale-") && phase === 0) {
        phase = 1;
        // A racer replaced the canonical lock between our read and our rename: what we
        // move is not the file we judged.
        fs.unlinkSync(p);
        fs.writeFileSync(p, lineA);
        return fs.renameSync(p, b);
      }
      if (a.includes(".stale-") && b === p) {
        // A third contender claimed the canonical path before the restore.
        fs.writeFileSync(p, lineB);
        return fs.renameSync(a, b);
      }
      return fs.renameSync(a, b);
    },
  };
  equal(trySessionLock(h, sessionDirName(id), { fs: stub, _hostId: () => self, _isAlive: () => false }), null);
  equal(fs.readFileSync(p, "utf8"), lineB, "the racer's fresh claim is never replaced");
});
