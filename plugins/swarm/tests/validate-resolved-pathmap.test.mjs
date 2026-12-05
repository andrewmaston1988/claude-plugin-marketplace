import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, strictEqual } from "node:assert/strict";
import { logicalPreview } from "../scripts/cmd-validate.mjs";

const MAP = [{ logical: "C:/code/repo", physical: "/home/u/code/repo", head: "a".repeat(40), snapshot: "/home/u/.swarm-service/snapshots/ab12cd34/repo" }];

const DOC = {
  resultsDir: "/home/u/code/repo/out",
  cwd: "/home/u/code/repo",
  tasks: [
    {
      id: "scan",
      model: "claude-haiku-4-5-20251001",
      prompt: "look",
      outputDir: "/home/u/code/repo/out/scan",
      mustRead: ["/home/u/code/repo/README.md", { path: "/home/u/code/repo/src/a.mjs", lines: [[1, 20]] }, { index: "/home/u/.swarm-service/snapshots/ab12cd34/repo/INDEX.md", lane: "x" }],
    },
    {
      id: "fan",
      model: "claude-haiku-4-5-20251001",
      prompt: "fan",
      child: [{ id: "inner", model: "claude-haiku-4-5-20251001", prompt: "inner", outputDir: "/home/u/code/repo/out/fan/inner" }],
    },
  ],
};

test("logicalPreview returns the document untouched when no path map is set", () => {
  strictEqual(logicalPreview(DOC, null), DOC);
});

test("logicalPreview spells the top-level and per-task path fields with the logical prefix", () => {
  const out = logicalPreview(DOC, MAP);
  equal(out.resultsDir, "C:/code/repo/out");
  equal(out.cwd, "C:/code/repo");
  equal(out.tasks[0].outputDir, "C:/code/repo/out/scan");
});

test("logicalPreview translates mustRead strings, path entries and index entries", () => {
  const [scan] = logicalPreview(DOC, MAP).tasks;
  deepEqual(scan.mustRead, [
    "C:/code/repo/README.md",
    { path: "C:/code/repo/src/a.mjs", lines: [[1, 20]] },
    { index: "C:/code/repo/INDEX.md", lane: "x" },
  ]);
});

test("logicalPreview translates child task paths", () => {
  const [, fan] = logicalPreview(DOC, MAP).tasks;
  equal(fan.child[0].outputDir, "C:/code/repo/out/fan/inner");
});

test("logicalPreview leaves unmapped and relative paths as they are", () => {
  const doc = { resultsDir: "out", tasks: [{ id: "t", outputDir: "/elsewhere/out", mustRead: ["README.md"] }] };
  deepEqual(logicalPreview(doc, MAP), doc);
});

test("logicalPreview does not mutate the document it is given", () => {
  const before = JSON.stringify(DOC);
  logicalPreview(DOC, MAP);
  equal(JSON.stringify(DOC), before);
});
