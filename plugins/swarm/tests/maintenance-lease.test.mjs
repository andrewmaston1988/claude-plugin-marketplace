// The maintenance writers (`swarm prune`, dead-engine `swarm stop`) hold an engine claim
// across unbounded filesystem work. A foreign host judges an unrefreshed claim dead after
// three heartbeats, so both must run a lease refresher for the whole write window.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual, rejects } from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cmdStop } from "../scripts/cmd-stop.mjs";
import { cmdPrune } from "../scripts/cmd-prune.mjs";
import { claimEngine } from "../src/engine-lock.mjs";
import { runScopeKey } from "../src/worktree.mjs";
import { spawnSync } from "node:child_process";
import { setSink } from "../src/ui.mjs";
import { gateConfig, tmp } from "./helpers/cli-fixture.mjs";
import { pruneFixture, writeFinishedRun, addDetachedTree, dropSnapPrune } from "./helpers/prune-fixture.mjs";
import { hostId } from "../src/wsl/paths.mjs";

const NOW = Date.now();
const line = (o) => JSON.stringify({ ts: new Date(NOW).toISOString(), ...o });

function deadRun(dir) {
  const resultsDir = join(dir, "out");
  mkdirSync(resultsDir, { recursive: true });
  const tasks = [{ id: "a", provider: "claude", model: "m" }];
  writeFileSync(join(resultsDir, "run.log"), [line({ event: "run-start", tasks }), line({ id: "a", state: "running" })].join("\n") + "\n");
  return resultsDir;
}

async function stop(dir, reap, refresher, claimEngineAt) {
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, gateConfig({ heartbeatSecs: 0.1 }));
  const prev = process.env.SWARM_CONFIG;
  process.env.SWARM_CONFIG = cfg;
  let stdout = "", stderr = "";
  const restore = setSink({ stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: (s) => { stderr += s; return true; } } });
  try {
    return { status: await cmdStop([join(dir, "out")], { reap, _startLeaseRefresher: refresher, _claimEngine: claimEngineAt }), stdout, stderr };
  } finally { restore(); if (prev === undefined) delete process.env.SWARM_CONFIG; else process.env.SWARM_CONFIG = prev; }
}

// A prune fixture with its home and config in place and a tree to remove. `fn` runs
// before the fixture is dropped, so it can assert on what survived.
async function withPruneRun(fn) {
  const f = pruneFixture();
  const prevHome = process.env.SWARM_HOME, prevConfig = process.env.SWARM_CONFIG;
  process.env.SWARM_HOME = join(f.dir, "home");
  process.env.SWARM_CONFIG = join(f.dir, "home", "config.json");
  const sink = { stdout: "", stderr: "" };
  const restore = setSink({ stdout: { write: (s) => { sink.stdout += s; return true; } }, stderr: { write: (s) => { sink.stderr += s; return true; } } });
  try {
    writeFinishedRun(f.resultsDir, []);
    addDetachedTree(f);
    await fn({ f, home: join(f.dir, "home"), sink });
  } finally {
    restore();
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
    if (prevConfig === undefined) delete process.env.SWARM_CONFIG; else process.env.SWARM_CONFIG = prevConfig;
    dropSnapPrune(f);
  }
}

test("stop's dead-engine claim is refreshed for the whole write window", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir);
    const events = [];
    const r = await stop(dir, () => ({ killed: [], failure: null }), (claim, opts) => {
      events.push(["start", claim.path, opts.heartbeatMs]);
      return { stop() { events.push(["stop", existsSync(join(resultsDir, "engine.lock"))]); } };
    });
    equal(r.status, 0, r.stdout + r.stderr);
    deepEqual(events[0], ["start", join(resultsDir, "engine.lock"), 100], "the claim is refreshed from its own handle");
    deepEqual(events[1], ["stop", true], "the refresher stops while the claim is still on disk, before release");
    equal(existsSync(join(resultsDir, "engine.lock")), false, "the claim is released after the refresher stops");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("prune's maintenance claim is refreshed for the whole removal window", async () => {
  await withPruneRun(async ({ f, sink }) => {
    const events = [];
    const status = await cmdPrune([f.resultsDir], {
      usage: "usage",
      _startLeaseRefresher: (claim, opts) => {
        events.push(["start", claim.path, opts.heartbeatMs]);
        return { stop() { events.push(["stop", existsSync(join(f.resultsDir, "engine.lock"))]); } };
      },
    });
    equal(status, 0, sink.stderr);
    deepEqual(events[0], ["start", join(f.resultsDir, "engine.lock"), 15_000], "the claim is refreshed from its own handle");
    deepEqual(events[1], ["stop", true], "the refresher stops while the claim is still on disk, before release");
    equal(existsSync(join(f.resultsDir, "engine.lock")), false, "the claim is released after the refresher stops");
    ok(!existsSync(f.tree), "the tree was removed");
  });
});

// The mover claims its lease before it scans engine claims. A maintenance writer that
// claims a run dir after that scan can have the dir renamed out from under it, so both
// refuse while the lease is live instead of taking a claim inside a moving root.
function liveMigrateLease(home) {
  writeFileSync(join(home, ".migrate.lock"), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
}

test("prune refuses while migrate-home holds the lease, removing nothing", async () => {
  await withPruneRun(async ({ f, home, sink }) => {
    liveMigrateLease(home);
    const status = await cmdPrune([f.resultsDir], { usage: "usage" });
    equal(status, 1);
    ok(existsSync(f.tree), "the tree survives a refused prune");
    ok(/migrate-home/.test(sink.stderr), sink.stderr);
  });
});

// The mover claims its lease before it scans engine claims, but the pre-check and the
// engine claim are not one step. A lease that lands between them must still refuse.
test("prune rechecks the migration lease after its claim and gives the claim back", async () => {
  await withPruneRun(async ({ f, home, sink }) => {
    let claimed = false;
    const claimThenMigrate = (dir, opts) => {
      const r = claimEngine(dir, opts);
      if (r.ok) { claimed = true; liveMigrateLease(home); }
      return r;
    };
    const status = await cmdPrune([f.resultsDir], { usage: "usage", _claimEngine: claimThenMigrate });
    equal(status, 1, sink.stderr);
    equal(claimed, true, "the claim must be taken before the second read");
    ok(existsSync(f.tree), "the tree survives a refused prune");
    equal(existsSync(join(f.resultsDir, "engine.lock")), false, "the refused claim is released");
    ok(/migrate-home/.test(sink.stderr), sink.stderr);
  });
});

// The rollback undoes only what the claim's mkdir built: the mover may have renamed the run
// dir away, and the empty project dir it lived in is not this claim's to remove.
test("prune's refusal rollback removes only the chain its claim created", async () => {
  const dir = tmp();
  const prevHome = process.env.SWARM_HOME, prevConfig = process.env.SWARM_CONFIG;
  const home = join(dir, "home");
  const project = join(home, "output", "R");
  const resultsDir = join(project, "X");
  try {
    process.env.SWARM_HOME = home;
    process.env.SWARM_CONFIG = join(home, "config.json");
    mkdirSync(project, { recursive: true });
    writeFinishedRun(resultsDir, []);
    writeFileSync(join(resultsDir, "manifest.json"), JSON.stringify({ resultsDir, cwd: dir, tasks: [] }));
    const branch = `swarm/${runScopeKey(resultsDir)}/leaf`;
    spawnSync("git", ["branch", branch, "HEAD"], { cwd: dir, windowsHide: true });
    let stderr = "";
    const restore = setSink({ stdout: { write: () => true }, stderr: { write: (s) => { stderr += s; return true; } } });
    const claimAfterMove = (d, opts) => {
      rmSync(d, { recursive: true, force: true }); // the mover renamed it away before the claim
      const r = claimEngine(d, opts);
      liveMigrateLease(home);
      return r;
    };
    try {
      const status = await cmdPrune([resultsDir], { usage: "usage", _claimEngine: claimAfterMove });
      equal(status, 1, stderr);
    } finally { restore(); }
    ok(/migrate-home/.test(stderr), stderr);
    ok(!existsSync(resultsDir), "the empty run dir the claim re-created is rolled back");
    ok(existsSync(project), "a pre-existing empty project dir is not the claim's to remove");
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
    if (prevConfig === undefined) delete process.env.SWARM_CONFIG; else process.env.SWARM_CONFIG = prevConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prune releases its claim when the lease refresher cannot start", async () => {
  await withPruneRun(async ({ f }) => {
    await rejects(
      () => cmdPrune([f.resultsDir], { usage: "usage", _startLeaseRefresher: () => { throw new Error("no worker"); } }),
      /no worker/,
    );
    equal(existsSync(join(f.resultsDir, "engine.lock")), false, "the cleanup scope releases the claim");
    ok(existsSync(f.tree), "nothing was removed");
  });
});

test("stop's dead-engine path refuses while migrate-home holds the lease, writing nothing", async () => {
  const dir = tmp();
  const prevHome = process.env.SWARM_HOME;
  try {
    const resultsDir = deadRun(dir);
    process.env.SWARM_HOME = join(dir, "home");
    liveMigrateLease(join(dir, "home"));
    const r = await stop(dir, () => ({ killed: [], failure: null }));
    equal(r.status, 1);
    ok(/migrate-home/.test(r.stderr), r.stderr);
    ok(!readFileSync(join(resultsDir, "run.log"), "utf8").includes('"run-stop"'), "no run-stop is written");
    equal(existsSync(join(resultsDir, "summary.json")), false, "no summary is written");
    equal(existsSync(join(resultsDir, "engine.lock")), false, "no maintenance claim is taken");
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop's dead-engine path rechecks the lease after its claim and gives the claim back", async () => {
  const dir = tmp();
  const prevHome = process.env.SWARM_HOME;
  try {
    const resultsDir = deadRun(dir);
    const home = join(dir, "home");
    process.env.SWARM_HOME = home;
    let claimed = false;
    const claimThenMigrate = (d, opts) => {
      const r = claimEngine(d, opts);
      if (r.ok) { claimed = true; liveMigrateLease(home); }
      return r;
    };
    const r = await stop(dir, () => ({ killed: [], failure: null }), undefined, claimThenMigrate);
    equal(r.status, 1, r.stdout + r.stderr);
    equal(claimed, true, "the claim must be taken before the second read");
    ok(/migrate-home/.test(r.stderr), r.stderr);
    ok(!readFileSync(join(resultsDir, "run.log"), "utf8").includes('"run-stop"'), "no run-stop is written");
    equal(existsSync(join(resultsDir, "summary.json")), false, "no summary is written");
    equal(existsSync(join(resultsDir, "engine.lock")), false, "the refused claim is released");
  } finally {
    if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop releases its claim when the lease refresher cannot start", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir);
    await rejects(
      () => stop(dir, () => ({ killed: [], failure: null }), () => { throw new Error("no worker"); }),
      /no worker/,
    );
    equal(existsSync(join(resultsDir, "engine.lock")), false, "the cleanup scope releases the claim");
    ok(!readFileSync(join(resultsDir, "run.log"), "utf8").includes('"run-stop"'), "no run-stop is written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
