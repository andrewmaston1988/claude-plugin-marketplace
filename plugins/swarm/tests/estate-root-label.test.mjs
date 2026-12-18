// Lane test for estate.mjs's root label: the page keys a same-name pair apart by
// `${rootLabel}/${project}/${name}`, so the label must be "runs" or "output" and
// never the absolute directory the row came from.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildSnapshot } from "./helpers/serve-rust-bridge.mjs";

function listed(dir, project, name) {
  return { dir, project, name, mtimeMs: 1, startedMs: null, active: false, aborted: false, stopped: false };
}

test("buildSnapshot rows carry rootLabel 'runs'/'output' for the two roots, with no absolute path", () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-estate-label-"));
  try {
    const rows = [
      listed(join(home, "runs", "C--code-x", "review-2"), "C--code-x", "review-2"),
      listed(join(home, "output", "C--code-x", "review-2"), "C--code-x", "review-2"),
    ];
    const snapshot = buildSnapshot(home, new Map(), {
      now: 1,
      _listRuns: () => rows,
      _readRun: () => null,
    });
    deepEqual(snapshot.rows.map((r) => r.rootLabel), ["runs", "output"]);
    deepEqual(snapshot.rows.map((r) => `${r.rootLabel}/${r.project}/${r.name}`), [
      "runs/C--code-x/review-2",
      "output/C--code-x/review-2",
    ]);
    // The row is forwarded to the page: an absolute home path in it would leak.
    ok(!JSON.stringify(snapshot.rows).includes(home), "no absolute path in the forwarded row");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("buildSnapshot keeps one rootLabel per row when both roots carry the same project/name", () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-estate-label-pair-"));
  try {
    const snapshot = buildSnapshot(home, new Map(), {
      now: 1,
      _listRuns: () => [
        listed(join(home, "runs", "R", "X"), "R", "X"),
        listed(join(home, "output", "R", "X"), "R", "X"),
      ],
      _readRun: () => null,
    });
    equal(snapshot.rows.length, 2);
    equal(new Set(snapshot.rows.map((r) => `${r.rootLabel}/${r.project}/${r.name}`)).size, 2);
    for (const row of snapshot.rows) ok(["runs", "output"].includes(row.rootLabel));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
