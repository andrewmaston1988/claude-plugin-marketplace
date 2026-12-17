// The SessionStart sweep of .sessions/: the 7-day directory rule and per-artifact TTLs,
// the per-session lock, the leaf-start throttle, abandoned-lock cleanup and the
// pre-upgrade port-touch reap. Split from ultraswarm.test.mjs at that file's size bar.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sweepSessions, sweepOnStart, LEAF_SWEEP_INTERVAL_MS } from "../hooks/ultraswarm.mjs";
import { releaseSessionLock, sessionDir, sessionDirName, sessionLockPath, trySessionLock } from "../src/session-dir.mjs";
import { swarmTempDir } from "../src/temp-dir.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;

function age(path, days) {
  const at = new Date(Date.now() - days * DAY_MS);
  utimesSync(path, at, at);
}

// A session directory holding the named artifacts, each `days` old, with the directory's
// own mtime also `days` old unless `dirDays` says otherwise.
function sessionFixture(home, id, { dirDays = 30, files = {} } = {}) {
  const dir = sessionDir(home, id);
  mkdirSync(dir, { recursive: true });
  for (const [name, days] of Object.entries(files)) {
    const p = join(dir, name);
    writeFileSync(p, "x");
    age(p, days);
  }
  age(dir, dirDays);
  return dir;
}

// ---- SessionStart sweep of .sessions/ ----
// One cross-session walk: a directory is removed only when its newest activity (its own
// mtime or any regular file's) is older than 7 days and every file is past its own TTL.
// The port-touch log keeps its 14-day lifetime; the lock stays outside the measured dir.

test("sweep removes an idle session directory and keeps a fresh one", () => {
  const home = swarmTempDir("sweep-idle-");
  try {
    const idle = sessionFixture(home, "idle", { dirDays: 30, files: { "skill-ack": 30 } });
    const active = sessionFixture(home, "active", { dirDays: 1, files: { "skill-ack": 1 } });
    sweepSessions({ home });
    equal(existsSync(idle), false, "an idle session goes at 7 days");
    equal(existsSync(active), true, "a fresh session is kept");
    ok(existsSync(join(active, "skill-ack")), "an active session keeps its ack marker");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The clock is the maximum over the directory and every regular file inside it, not the
// directory's own mtime: a stale directory with a marker touched today is active.
test("a stale directory mtime does not make an active session sweepable", () => {
  const home = swarmTempDir("sweep-newest-");
  try {
    const dir = sessionFixture(home, "touched", { dirDays: 30, files: { "skill-ack": 0 } });
    sweepSessions({ home });
    equal(existsSync(dir), true, "the file's fresh mtime is the newest activity");
    ok(existsSync(join(dir, "skill-ack")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the port-touch log keeps its own 14-day lifetime", () => {
  const home = swarmTempDir("sweep-port-");
  try {
    const eight = sessionFixture(home, "port-8", { dirDays: 8, files: { "port-touched": 8 } });
    const fifteen = sessionFixture(home, "port-15", { dirDays: 15, files: { "port-touched": 15 } });
    sweepSessions({ home });
    equal(existsSync(eight), true, "8 days is inside the 14-day port-touch lifetime");
    ok(existsSync(join(eight, "port-touched")), "the log survives while it is within its TTL");
    equal(existsSync(fifteen), false, "at 15 days the directory goes with the log");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Per-artifact retention inside a session that is otherwise active: the expired log is
// deleted, the fresh marker and the directory stay.
test("an expired port-touch log in an active session is deleted, the session kept", () => {
  const home = swarmTempDir("sweep-per-artifact-");
  try {
    const dir = sessionFixture(home, "mixed", { dirDays: 1, files: { "port-touched": 15, "skill-ack": 1 } });
    sweepSessions({ home });
    equal(existsSync(dir), true);
    equal(existsSync(join(dir, "port-touched")), false, "the 14-day log is gone");
    ok(existsSync(join(dir, "skill-ack")), "the fresh marker is untouched");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("only encoded direct children are sessions; the shared nudge maps and .locks are not", () => {
  const home = swarmTempDir("sweep-shape-");
  try {
    const sessions = join(home, ".sessions");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "nudge-agent.json"), "{}");
    writeFileSync(join(sessions, "nudge-workflow.json"), "{}");
    const other = join(sessions, "not-an-encoded-session");
    mkdirSync(other);
    writeFileSync(join(other, "skill-ack"), "1");
    for (const p of [join(sessions, "nudge-agent.json"), other, join(other, "skill-ack")]) age(p, 30);
    age(other, 30);

    sweepSessions({ home });

    ok(existsSync(join(sessions, "nudge-agent.json")), "a shared map is not a session directory");
    ok(existsSync(join(sessions, "nudge-workflow.json")));
    ok(existsSync(other), "a non-encoded child is never treated as a session");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the sweep never follows a symlinked session directory out of .sessions", () => {
  const home = swarmTempDir("sweep-link-");
  const outside = swarmTempDir("sweep-outside-");
  try {
    const target = join(outside, "keep.txt");
    writeFileSync(target, "keep");
    age(target, 30);
    age(outside, 30);
    const link = join(home, ".sessions", sessionDirName("evil"));
    mkdirSync(join(home, ".sessions"), { recursive: true });
    try {
      symlinkSync(outside, link, "dir");
    } catch {
      return; // symlink creation needs a privilege this host does not grant
    }
    sweepSessions({ home });
    ok(existsSync(target), "the symlink target is never deleted");
    ok(existsSync(link), "the link itself is not a session directory");
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

// The sweep takes the same per-session lock the writers use and never deletes a directory
// whose lock it cannot take. After the release the next sweep removes it.
test("the sweep skips a session whose lock a writer holds, then removes it after release", () => {
  const home = swarmTempDir("sweep-lock-");
  try {
    const id = "held";
    const dir = sessionFixture(home, id, { dirDays: 30, files: { "skill-ack": 30 } });
    const held = trySessionLock(home, sessionDirName(id));
    ok(held, "the writer holds the lock");
    equal(held.path, sessionLockPath(home, id), "a writer's raw id and the sweep's encoded name share one lock file");
    ok(held.path.startsWith(join(home, ".sessions", ".locks")), "the lock never leaves .sessions/.locks");
    sweepSessions({ home });
    equal(existsSync(dir), true, "a held session is never removed");
    equal(releaseSessionLock(held), true);
    sweepSessions({ home });
    equal(existsSync(dir), false, "once released, the idle directory is swept");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the sweep is a no-op when there is no .sessions tree", () => {
  const home = swarmTempDir("sweep-absent-");
  try {
    sweepSessions({ home });
    equal(existsSync(join(home, ".sessions")), false, "an absent tree is not created");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// claimSessionLock unlinks its temp in its own finally; a hook killed between the write
// and that unlink leaves one in .locks, which nothing else visits. Only a file older than
// the takeover window is an orphan.
test("the sweep removes abandoned lock files and keeps a live attempt and a real lock", () => {
  const home = swarmTempDir("sweep-locks-");
  try {
    const locks = join(home, ".sessions", ".locks");
    mkdirSync(locks, { recursive: true });
    const deadId = sessionDirName("swept");
    const deadTmp = join(locks, `${deadId}.lock.4321.abcdef.tmp`);
    const deadStale = join(locks, `${deadId}.lock.stale-4321-abcdef`);
    const liveTmp = join(locks, `${sessionDirName("live")}.lock.${process.pid}.abcdef.tmp`);
    const held = join(locks, `${sessionDirName("held")}.lock`);
    for (const p of [deadTmp, deadStale, liveTmp, held]) writeFileSync(p, "x");
    age(deadTmp, 0.01);
    age(deadStale, 0.01);

    sweepSessions({ home });

    equal(existsSync(deadTmp), false, "an orphaned claim temp is removed");
    equal(existsSync(deadStale), false, "an orphaned displaced lock is removed");
    equal(existsSync(liveTmp), true, "a temp from a live attempt is kept");
    equal(existsSync(held), true, "a real lock file is never removed");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Pre-upgrade port-touch logs sit at the home root, and nothing writes them now: the one
// cross-session sweep is their only reaper, keeping the same 14-day lifetime.
test("the sweep reaps a pre-upgrade port-touch log by its 14-day clock", () => {
  const home = swarmTempDir("sweep-legacy-port-");
  try {
    const old = join(home, ".port-touched-old-session");
    const fresh = join(home, ".port-touched-live-session");
    for (const p of [old, fresh]) writeFileSync(p, "swarm/run-1/leaf\n");
    age(old, 15);

    sweepSessions({ home });

    equal(existsSync(old), false, "a 15-day legacy log is removed");
    equal(existsSync(fresh), true, "a fresh legacy log is kept");
    equal(existsSync(join(home, ".sessions")), false, "reaping creates no .sessions tree");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A dispatch retains a session per leaf and every leaf fires SessionStart. An interactive
// start sweeps each time; a leaf sweeps at most once per window, so N leaves cost one walk.
test("a leaf SessionStart sweeps once per window while an interactive start always sweeps", () => {
  const home = swarmTempDir("sweep-throttle-");
  try {
    const now = Date.now();
    const first = sessionFixture(home, "leaf-1", { dirDays: 30, files: { "skill-ack": 30 } });
    equal(sweepOnStart({ home, correlated: true, now }), true, "the first leaf sweeps");
    equal(existsSync(first), false);

    const second = sessionFixture(home, "leaf-2", { dirDays: 30, files: { "skill-ack": 30 } });
    equal(sweepOnStart({ home, correlated: true, now: now + 60_000 }), false, "a second leaf inside the window is throttled");
    equal(existsSync(second), true, "the throttled start walks nothing");
    ok(existsSync(join(home, ".sessions", ".sweep")), "the stamp records the last walk");

    equal(sweepOnStart({ home, correlated: true, now: now + LEAF_SWEEP_INTERVAL_MS + 60_000 }), true, "past the window a leaf sweeps again");
    equal(existsSync(second), false);

    const third = sessionFixture(home, "interactive", { dirDays: 30, files: { "skill-ack": 30 } });
    equal(sweepOnStart({ home, correlated: false, now: now + 60_000 }), true, "an interactive start always sweeps");
    equal(existsSync(third), false, "even inside a leaf's window");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The sweep is the only SessionStart hook, and a leaf session sets CORRELATION_ID at
// start: the sweep must run before that early exit, on the SessionStart event alone, and
// against SWARM_HOME rather than a re-derived home.
test("the sweep runs on SessionStart even with CORRELATION_ID set, and not on UserPromptSubmit", () => {
  const hook = fileURLToPath(new URL("../hooks/ultraswarm.mjs", import.meta.url));
  const run = (payload, home) => spawnSync(process.execPath, [hook], {
    input: JSON.stringify(payload),
    env: { ...process.env, SWARM_HOME: home, CORRELATION_ID: "corr-1" },
    encoding: "utf8",
  });

  const startHome = swarmTempDir("sweep-start-");
  try {
    const dir = sessionFixture(startHome, "start", { dirDays: 30, files: { "skill-ack": 30 } });
    equal(run({ hook_event_name: "SessionStart" }, startHome).status, 0);
    equal(existsSync(dir), false, "a leaf SessionStart still sweeps");
  } finally {
    rmSync(startHome, { recursive: true, force: true });
  }

  const promptHome = swarmTempDir("sweep-prompt-");
  try {
    const dir = sessionFixture(promptHome, "prompt", { dirDays: 30, files: { "skill-ack": 30 } });
    equal(run({ hook_event_name: "UserPromptSubmit", prompt: "hello" }, promptHome).status, 0);
    equal(existsSync(dir), true, "the sweep stays on the startup event");
  } finally {
    rmSync(promptHome, { recursive: true, force: true });
  }
});

// The sweep's pre-lock lstat is only a filter. A dispatch touch landing between that read
// and the lock is the session's newest activity, so the decision must be made from a stat
// taken under the lock rather than the stale one.
test("a dispatch touch between the sweep's lstat and its lock keeps the session", () => {
  const home = swarmTempDir("sweep-toc-");
  try {
    const dir = sessionFixture(home, "raced", { dirDays: 30, files: { "skill-ack": 30 } });
    const io = {
      ...fs,
      linkSync(a, b) {
        // The dispatch gate's directory touch, before the sweep's claim is published.
        const at = new Date();
        fs.utimesSync(dir, at, at);
        return fs.linkSync(a, b);
      },
    };
    sweepSessions({ home, fs: io });
    equal(existsSync(dir), true, "the fresh activity, read under the lock, keeps the session");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
