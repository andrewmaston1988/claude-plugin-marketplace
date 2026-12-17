// The scheduler's direct results writes are results mutations like any other: a displaced
// engine must not append an ask log, a read plan, a schema or a re-ask file into the
// successor's run dir. One bound-but-lost claim must stop each of them before it writes.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bindEngineClaim, unbindEngineClaim, EngineClaimLost } from "../src/engine-claim-guard.mjs";
import { writeStrictSchema } from "../src/scheduler/run-task.mjs";
import { writeReadPlan, appendAskLog } from "../src/scheduler/launch.mjs";
import { writeReaskFile, writeSchemaFile } from "../src/scheduler/reask-file.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "fenced-write-"));

// A claim bound to `resultsDir` that no longer verifies: exactly the state a displaced
// engine is in when a successor has taken the canonical lock.
function loseClaim(resultsDir) {
  bindEngineClaim(resultsDir, { path: join(resultsDir, "engine.lock"), ino: 1, line: "lost" }, () => false);
}

test("a lost claim stops the ask log, read plan, strict schema, schema fallback and re-ask file", () => {
  const resultsDir = dir();
  mkdirSync(join(resultsDir, "results"), { recursive: true });
  const cwd = dir();
  writeFileSync(join(cwd, "a.txt"), "x\n");
  loseClaim(resultsDir);
  try {
    const cases = {
      "ask log": () => appendAskLog(resultsDir, "a", "q", "answer"),
      "read plan": () => writeReadPlan({ id: "a", mustRead: ["a.txt"] }, cwd, resultsDir, {}, "codex", writeFileSync),
      "strict schema": () => writeStrictSchema(resultsDir, "a", { type: "object", properties: { s: { type: "string" } }, required: ["s"], additionalProperties: false }),
      "schema fallback": () => writeSchemaFile(resultsDir, join(resultsDir, "a.schema.json"), { type: "object" }),
      "re-ask file": () => writeReaskFile(join(resultsDir, "reask", "a.json"), "{}", { resultsDir }),
    };
    for (const [name, run] of Object.entries(cases)) {
      let threw = null;
      try { run(); } catch (e) { threw = e; }
      ok(threw instanceof EngineClaimLost, `${name} must be fenced by the bound claim`);
    }
    ok(!existsSync(join(resultsDir, "results", "a.ask.log")), "no ask log is written on loss");
    ok(!existsSync(join(resultsDir, "results", "a.reads-1.txt")), "no read plan is written on loss");
    ok(!existsSync(join(resultsDir, "a.schema.json")), "no schema is written on loss");
    ok(!existsSync(join(resultsDir, "reask", "a.json")), "no re-ask file is written on loss");
  } finally { unbindEngineClaim(resultsDir); }
});

test("with no bound claim the same writes land", () => {
  const resultsDir = dir();
  mkdirSync(join(resultsDir, "results"), { recursive: true });
  const cwd = dir();
  writeFileSync(join(cwd, "a.txt"), "x\n");
  appendAskLog(resultsDir, "a", "q", "answer");
  writeReadPlan({ id: "a", mustRead: ["a.txt"] }, cwd, resultsDir, {}, "codex", writeFileSync);
  writeStrictSchema(resultsDir, "a", { type: "object", properties: { s: { type: "string" } }, required: ["s"], additionalProperties: false });
  writeSchemaFile(resultsDir, join(resultsDir, "b.schema.json"), { type: "object" });
  writeReaskFile(join(resultsDir, "reask", "a.json"), "{}", { resultsDir });
  ok(existsSync(join(resultsDir, "results", "a.ask.log")));
  ok(existsSync(join(resultsDir, "results", "a.reads-1.txt")));
  ok(existsSync(join(resultsDir, "a.schema.json")));
  ok(existsSync(join(resultsDir, "b.schema.json")));
  ok(existsSync(join(resultsDir, "reask", "a.json")));
});
