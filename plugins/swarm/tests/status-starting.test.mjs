import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { hostId } from "../src/wsl/paths.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";

// The claim's host is this process's own, so a status read judges it the way the engine
// lock does: the pid is probed locally, not treated as foreign.
const ownClaim = (pid) => `${new Date().toISOString()} ${pid} ${hostId()}\n`;

test("status: a claimed dir with no run.log yet reads as starting, not as a wrong path", async () => {
  const dir = tmp();
  try {
    const rd = join(dir, "run");
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(rd, "engine.lock"), "2026-12-14T22:50:00.000Z 4242 windows\n");
    const r = await runCliInProcess(["status", rd], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0);
    ok(r.stdout.includes("starting"), r.stdout);
    ok(!r.stdout.includes("not the run's resultsDir"), r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status: a live same-host claim with no heartbeat yet is still starting, never pronounced dead", async () => {
  const dir = tmp();
  try {
    const rd = join(dir, "run");
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(rd, "engine.lock"), ownClaim(process.pid));
    const r = await runCliInProcess(["status", rd], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0);
    ok(r.stdout.includes("starting"), r.stdout);
    ok(r.stdout.includes("check again in a few seconds"), r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("status: a claim whose engine is gone reads as dead, not as a retry in a few seconds", async () => {
  const dir = tmp();
  try {
    const rd = join(dir, "run");
    mkdirSync(rd, { recursive: true });
    writeFileSync(join(rd, "engine.lock"), ownClaim(999999));
    const r = await runCliInProcess(["status", rd], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0);
    ok(!r.stdout.includes("check again in a few seconds"), r.stdout);
    ok(/stale|gone/.test(r.stdout), r.stdout);
    ok(r.stdout.includes("run.log"), r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
