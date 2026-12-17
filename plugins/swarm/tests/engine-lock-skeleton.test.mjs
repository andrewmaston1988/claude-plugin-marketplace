// The unstarted-run skeleton predicate: the one verdict the both-root collision resolver
// and the mover share for "this side of a (project, name) collision is empty". Split out
// of engine-lock.test.mjs to keep each file under the size bar; the claim and lease tests
// stay there.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, existsSync } from "node:fs";
import * as nodeFs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { engineLockPath, unstartedRunSkeleton } from "../src/engine-lock.mjs";
import { sweepLockScratch } from "../src/lock-file.mjs";
import { touchHeartbeat } from "../src/results.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "swarm-lock-"));
const DEAD_PID = 999_999;
const LIVE_PID = 4242;

function writeLock(dir, pid) {
  writeFileSync(engineLockPath(dir), `${new Date().toISOString()} ${pid}\n`);
}

// ── unstartedRunSkeleton ──────────────────────────────────────────────────────
// One predicate answers "is this side of a (project, name) collision empty?" for the
// bare-resume resolver and the mover. Its allowed set is a SUBSET, not a fixed list:
// claimEngine mkdirs and claims before initResultsDir, so a crash leaves any combination
// of the residue below; only an entry outside it — or a live claim — makes it non-empty.

const STARTUP_LOG = [
  JSON.stringify({ ts: "2026-01-01T00:00:00Z", event: "run-start", pid: 1, tasks: [{ id: "a", model: "m" }] }),
  JSON.stringify({ ts: "2026-01-01T00:00:00Z", event: "bases", bases: {} }),
].join("\n") + "\n";

const skeletonDir = (fn) => { const dir = tmp(); fn(dir); return dir; };

test("unstartedRunSkeleton: an empty directory is the empty side", () => {
  const dir = tmp();
  try {
    equal(unstartedRunSkeleton(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: every partial claim/startup residue shape is a skeleton", () => {
  const shapes = {
    "only a dead engine.lock": (dir) => writeLock(dir, DEAD_PID),
    "a dead engine.lock and an empty results/": (dir) => {
      writeLock(dir, DEAD_PID);
      mkdirSync(join(dir, "results"));
    },
    "the whole residue set": (dir) => {
      writeLock(dir, DEAD_PID);
      mkdirSync(join(dir, "results"));
      writeFileSync(join(dir, ".gitignore"), "*\n");
      writeFileSync(join(dir, "bases.json"), "{}\n");
      writeFileSync(join(dir, "manifest.json"), "{}\n");
      writeFileSync(join(dir, "run.log"), STARTUP_LOG);
      writeFileSync(join(dir, ".engine.mutation.lock"), `${new Date().toISOString()} ${DEAD_PID}\n`);
    },
    "a torn tail after the startup pair": (dir) => {
      writeLock(dir, DEAD_PID);
      writeFileSync(join(dir, "run.log"), `${STARTUP_LOG}{"event":"run-sta`);
    },
  };
  for (const [name, build] of Object.entries(shapes)) {
    const dir = skeletonDir(build);
    try {
      equal(unstartedRunSkeleton(dir), true, name);
      equal(unstartedRunSkeleton(dir, { heartbeatMs: 60_000 }), true, `${name} (explicit lease)`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("unstartedRunSkeleton: a killed publisher's scratch is residue, never run history", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, ".gitignore"), "*\n");
    writeFileSync(join(dir, `.engine.mutation.lock.${DEAD_PID}.a1b2c3d4e5f6.tmp`), "line\n");
    writeFileSync(join(dir, `.engine.mutation.lock.stale-${DEAD_PID}-0`), "line\n");
    writeFileSync(join(dir, `engine.lock.${DEAD_PID}.a1b2c3d4e5f6.tmp`), "line\n");
    equal(unstartedRunSkeleton(dir), true,
      "a stranded publication temp or displaced claim cannot make an unstarted run look populated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepLockScratch: an abandoned temp goes, a live temp and a displaced claim stay", () => {
  const dir = tmp();
  try {
    const aged = join(dir, `.engine.mutation.lock.${process.pid}.a1b2c3d4e5f6.tmp`);
    const fresh = join(dir, `.engine.mutation.lock.${process.pid}.0123456789ab.tmp`);
    const stale = join(dir, `.engine.mutation.lock.stale-${process.pid}-0`);
    for (const p of [aged, fresh, stale]) writeFileSync(p, "line\n");
    const old = new Date(Date.now() - 120_000);
    utimesSync(aged, old, old);
    equal(sweepLockScratch(dir, { fs: nodeFs }), 1);
    equal(existsSync(aged), false, "a temp older than the publication window is abandoned");
    equal(existsSync(fresh), true, "a live publication's temp lasts two syscalls and is left alone");
    equal(existsSync(stale), true, "a displaced claim is the recovery copy, never reaped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: a WSL run record written before the first heartbeat is skeleton residue", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    writeFileSync(join(dir, "wsl.json"), JSON.stringify({ host: "wsl:Ubuntu", requester: "/mnt/c/x", pathMap: [], pushed: {} }));
    equal(unstartedRunSkeleton(dir), true, "the service parent writes wsl.json as soon as it names the dir");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: a live engine.lock is never a skeleton", () => {
  const dir = tmp();
  try {
    writeLock(dir, process.pid);
    equal(unstartedRunSkeleton(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: an unreadable lock is not proven dead, so it is non-empty", () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, "engine.lock")); // a directory where the lock should be: readFileSync throws
    equal(unstartedRunSkeleton(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: a heartbeat makes a crashed dir non-empty", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    touchHeartbeat(dir, new Date().toISOString(), DEAD_PID);
    equal(unstartedRunSkeleton(dir, { heartbeatMs: 5000 }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: a run.log event beyond the startup pair is a real run", () => {
  const dir = tmp();
  try {
    writeLock(dir, DEAD_PID);
    writeFileSync(join(dir, "run.log"), `${STARTUP_LOG}${JSON.stringify({ ts: "2026-01-01T00:00:01Z", event: "task", id: "a" })}\n`);
    equal(unstartedRunSkeleton(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unstartedRunSkeleton: a written result, a summary or any other entry is non-empty", () => {
  const fixtures = {
    "results/ holding a result": (dir) => {
      mkdirSync(join(dir, "results"));
      writeFileSync(join(dir, "results", "a.json"), "{}\n");
    },
    "a summary.json": (dir) => writeFileSync(join(dir, "summary.json"), "{}\n"),
    "a trees/ record": (dir) => {
      mkdirSync(join(dir, "trees"));
      writeFileSync(join(dir, "trees", "a.json"), "{}\n");
    },
  };
  for (const [name, build] of Object.entries(fixtures)) {
    const dir = skeletonDir(build);
    try {
      equal(unstartedRunSkeleton(dir), false, name);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// A foreign claim is judged by the configured lease, not stale()'s 15 s default:
// at heartbeatSecs 60 a 60 s-old lock is inside three configured heartbeats and is
// still live, where the default would call it dead at 45 s and merge a live run.
test("unstartedRunSkeleton: the configured lease judges a foreign claim, not the 15 s default", () => {
  const dir = tmp();
  try {
    writeFileSync(engineLockPath(dir), `${new Date(Date.now() - 60_000).toISOString()} ${LIVE_PID} foreign-host:test\n`);
    const old = new Date(Date.now() - 60_000);
    utimesSync(engineLockPath(dir), old, old);
    equal(unstartedRunSkeleton(dir, { heartbeatMs: 60_000 }), false, "60 s old is live under a 60 s heartbeat");
    equal(unstartedRunSkeleton(dir), true, "the 15 s default would already have called it dead");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
