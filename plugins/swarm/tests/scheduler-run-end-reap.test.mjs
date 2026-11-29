import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runPlan } from "../src/scheduler.mjs";
import { engineLockPath } from "../src/engine-lock.mjs";
import { CFG, tmp, task, plan, fakeSpawnFactory, makeIo } from "./helpers/scheduler-fixtures.mjs";

test("a throw from the run-end reap leaves the run's outcome alone and still releases the engine", async () => {
  const dir = tmp();
  try {
    const io = makeIo(fakeSpawnFactory(() => ({ output: "ok" })));
    const reap = io.reap;
    io.reap = (records, opts) => {
      if (opts?.children?.size === 0 || !opts?.children) throw new Error("reap boom");
      return reap(records, opts);
    };
    const p = plan(dir, [task("a", { cwd: dir, originalCwd: dir })]);
    const out = await runPlan(p, { ...CFG, provider: { ...CFG.provider, allowedRoots: [dir] } }, io);
    ok(out.summary, "the summary is still produced");
    equal(out.summary.tasks.find((t) => t.id === "a").state, "ok", "the run's real outcome is unchanged");
    ok(!existsSync(engineLockPath(p.resultsDir)), "releaseEngine still ran");
    const log = readFileSync(join(p.resultsDir, "run.log"), "utf8");
    ok(log.includes('"reap-failed"'), "the failure is on the record");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
