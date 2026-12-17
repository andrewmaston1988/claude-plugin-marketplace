// A strict-schema write is the first results mutation of a leaf. When the fence refuses it —
// a busy mutex or a displaced claim — runTask must settle a failed leaf row rather than
// reject the scheduler's promise and take the whole run down with it.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runTask } from "../src/scheduler.mjs";
import { bindEngineClaim, unbindEngineClaim } from "../src/engine-claim-guard.mjs";
import { CFG, task } from "./helpers/scheduler-fixtures.mjs";

const RETURNS = {
  type: "object",
  properties: { s: { type: "string" } },
  required: ["s"],
  additionalProperties: false,
};

test("runTask: a strict-schema write refused by the fence settles a failed row, never rejects", async () => {
  const resultsDir = mkdtempSync(join(tmpdir(), "swarm-run-task-schema-"));
  try {
    bindEngineClaim(resultsDir, { path: join(resultsDir, "engine.lock"), ino: 1, line: "lost" }, () => false);
    let spawned = 0;
    const io = { spawn() { spawned++; throw new Error("must not spawn"); }, now: () => Date.now(), env: {} };
    const result = await runTask(
      task("schema-refused", { returns: RETURNS }), "go", CFG, io, null, {}, { resultsDir },
    );
    equal(result.ok, false);
    equal(spawned, 0, "no leaf is dispatched under a lost claim");
    ok(/engine claim/i.test(result.output), result.output);
  } finally {
    unbindEngineClaim(resultsDir);
    rmSync(resultsDir, { recursive: true, force: true });
  }
});
