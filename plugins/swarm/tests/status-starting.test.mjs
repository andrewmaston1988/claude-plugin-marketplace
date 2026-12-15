import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runCliInProcess } from "./helpers/cli.mjs";
import { tmp } from "./helpers/cli-fixture.mjs";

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
