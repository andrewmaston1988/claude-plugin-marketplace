// The leaf's answer is stored once: writeResult drops an `output` that is exactly the
// JSON of `outputJson`, and readResult rebuilds it so every reader of `.output` is unchanged.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initResultsDir, readResult, resultPath, writeResult } from "../src/results.mjs";

function runDir() {
  return initResultsDir(mkdtempSync(join(tmpdir(), "swarm-result-dedupe-")));
}

const onDisk = (dir, id) => JSON.parse(readFileSync(resultPath(dir, id), "utf8"));

test("a duplicate output is absent from the file and present again from readResult", () => {
  const dir = runDir();
  try {
    const outputJson = { verdict: "pass", sites: [{ f: "a.mjs" }, { f: "b.mjs" }] };
    writeResult(dir, "judge", {
      id: "judge",
      provider: "claude",
      model: "claude-haiku-4-5-20251001",
      ok: true,
      exit: 0,
      prompt: "the prompt stays",
      output: JSON.stringify(outputJson),
      outputJson,
    });

    const stored = onDisk(dir, "judge");
    equal(stored.output, undefined, "the answer is stored once, in outputJson");
    deepEqual(stored.outputJson, outputJson);
    equal(stored.prompt, "the prompt stays", "only the duplicated output is dropped");

    const read = readResult(dir, "judge");
    equal(read.output, JSON.stringify(outputJson), "readResult rebuilds the raw output");
    deepEqual(read.outputJson, outputJson);
    equal(read.prompt, "the prompt stays");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readResult rebuilds output for a record the old writer left with outputJson only", () => {
  const dir = runDir();
  try {
    const outputJson = [{ ok: true }, { ok: false }];
    writeFileSync(resultPath(dir, "agg"), JSON.stringify({ id: "agg", model: "m", ok: true, outputJson }), "utf8");
    const read = readResult(dir, "agg");
    equal(read.output, JSON.stringify(outputJson));
    deepEqual(read.outputJson, outputJson);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pretty-printed output for a structured leaf is kept on disk", () => {
  const dir = runDir();
  try {
    const outputJson = { verdict: "pass", sites: [{ f: "a.mjs" }, { f: "b.mjs" }] };
    const output = JSON.stringify(outputJson, null, 2) + "\n";
    writeResult(dir, "pretty", { id: "pretty", model: "m", ok: true, output, outputJson });
    equal(onDisk(dir, "pretty").output, output, "a pretty-printed answer keeps its own output");
    deepEqual(onDisk(dir, "pretty").outputJson, outputJson);
    equal(readResult(dir, "pretty").output, output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compact output byte-identical to outputJson is dropped", () => {
  const dir = runDir();
  try {
    const outputJson = { verdict: "pass", sites: [{ f: "a.mjs" }, { f: "b.mjs" }] };
    writeResult(dir, "compact", { id: "compact", model: "m", ok: true, output: JSON.stringify(outputJson), outputJson });
    equal(onDisk(dir, "compact").output, undefined, "a compact duplicate is stored once");
    deepEqual(onDisk(dir, "compact").outputJson, outputJson);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prose around the JSON is kept byte-for-byte", () => {
  const dir = runDir();
  try {
    const output = 'Findings first.\n\n```json\n{"verdict":"pass"}\n```\n';
    writeResult(dir, "prose", { id: "prose", model: "m", ok: true, output, outputJson: { verdict: "pass" } });
    equal(onDisk(dir, "prose").output, output);
    equal(readResult(dir, "prose").output, output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("output that is not JSON is kept", () => {
  const dir = runDir();
  try {
    const output = "no JSON here — just the answer";
    writeResult(dir, "plain", { id: "plain", model: "m", ok: true, output });
    equal(onDisk(dir, "plain").output, output);
    equal(readResult(dir, "plain").output, output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
