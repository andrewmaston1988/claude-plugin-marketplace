// Migration home: one key for runs/ + output/, repo-local paths stay apart.
import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { rmSync, readFileSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { dedupeKey, dedupe, aggregate, overall, frontier, canonicalRunKey, gradedRunKeys } from "../src/scores.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { row, tmp, graded } from "./helpers/score-fixtures.mjs";

function lines(rows) {
  return rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

// A Claude-CLI stream-json transcript. Only assistant events carry the model the
// runner actually invoked.
function streamJson(...models) {
  return models.map((m) => JSON.stringify({ type: "assistant", message: { model: m, content: [] } })).join("\n") + "\n";
}

// ── migration home: one key for runs/ + output/, repo-local paths stay apart ──
// The store keeps rows written under runs/ before the move and output/ after it; both
// spellings are one run for grading and replacement keying, while a repository-local
// runs/ or output/ path keeps its own key. Every key function takes { home }, and the
// fixture home is custom-named, so a dropped argument changes the keys.

function migrationHome() {
  const root = tmp();
  return { root, home: join(root, "fixture-home"), processHome: join(root, "process-home") };
}

function withProcessHome(processHome, fn) {
  const prev = process.env.SWARM_HOME;
  process.env.SWARM_HOME = processHome;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.SWARM_HOME;
    else process.env.SWARM_HOME = prev;
  }
}

test("canonicalRunKey: runs/ and output/ anchors under one home key the same; a repo-local output keeps its own", () => {
  const { home } = migrationHome();
  const before = join(home, ".swarm", "runs", "R", "X");
  const after = join(home, ".swarm", "output", "R", "X");
  equal(canonicalRunKey(before, { home }), canonicalRunKey(after, { home }));
  equal(canonicalRunKey(after, { home }), "r/x");
  // The home clause recognises an output anchor directly under a custom home too.
  equal(canonicalRunKey(join(home, "runs", "R", "X"), { home }), canonicalRunKey(join(home, "output", "R", "X"), { home }));
  // A repository-local output path is not a Swarm anchor: it keeps its full path.
  const repoLocal = join(home, "repo", "output", "R", "X");
  ok(canonicalRunKey(repoLocal, { home }) !== canonicalRunKey(after, { home }),
    "a repository-local output path must not fold into the Swarm-home run with the same tail");
});

test("dedupeKey: a pre-move runs row and a post-move output row for one leaf are one sample", () => {
  const { home, processHome } = migrationHome();
  const before = graded({ resultsDir: join(home, "runs", "R", "X"), leaf: "L" });
  const after = graded({ resultsDir: join(home, "output", "R", "X"), leaf: "L" });
  equal(dedupeKey(before, { home }), dedupeKey(after, { home }));
  equal(dedupe([before, after], { home }).length, 1);
  // The nested aggregate -> dedupe chain must forward home: regrading a
  // migrated run replaces its row instead of adding a sample.
  equal(aggregate([before, after], { aspect: "depth", home }).aspects[0].cells[0].n, 1);
  // The process default is the negative control — a dropped home keys each
  // fixture-home spelling by full path and counts the pair twice.
  withProcessHome(processHome, () => {
    equal(aggregate([before, after], { aspect: "depth" }).aspects[0].cells[0].n, 2);
  });
});

test("dedupeKey: a repo-local runs/ row never shares a replacement key with a Swarm-home run", () => {
  const { home } = migrationHome();
  const repo = join(home, "repo");
  const local = graded({ resultsDir: join(repo, "runs", "R", "X"), leaf: "L" });
  const swarm = graded({ resultsDir: join(home, ".swarm", "runs", "R", "X"), leaf: "L" });
  ok(dedupeKey(local, { home }) !== dedupeKey(swarm, { home }));
  equal(aggregate([local, swarm], { aspect: "depth", home }).aspects[0].cells[0].n, 2);
  // Regrading either one replaces only its own row.
  const regraded = { ...local, grades: { ...local.grades, depth: 10 } };
  equal(aggregate([local, regraded, swarm], { aspect: "depth", home }).aspects[0].cells[0].n, 2,
    "regrading the repo-local run must replace its own row, not the Swarm-home one");
  // A repo-local output row dedupes only against itself.
  const out = graded({ resultsDir: join(repo, "output", "R", "X"), leaf: "L" });
  const outRegrade = { ...out, grades: { ...out.grades, depth: 9 } };
  ok(dedupeKey(out, { home }) !== dedupeKey(swarm, { home }));
  equal(dedupe([out, outRegrade], { home }).length, 1);
});

test("canonicalRunKey / gradedRunKeys: the documented repo-local runs/ grading-key exception", () => {
  const { home } = migrationHome();
  const local = graded({ resultsDir: join(home, "repo", "runs", "R", "X"), leaf: "L" });
  const swarm = graded({ resultsDir: join(home, ".swarm", "runs", "R", "X"), leaf: "L" });
  // The exception: the grading key folds the last runs/ segment unconditionally,
  // so a repo-local row and a Swarm-home run with the same tail share it.
  equal(canonicalRunKey(local.resultsDir, { home }), canonicalRunKey(swarm.resultsDir, { home }));
  deepEqual([...gradedRunKeys([local, swarm], { home })], [canonicalRunKey(local.resultsDir, { home })]);
  // ...while the replacement keys still differ, so the pair stays two samples.
  ok(dedupeKey(local, { home }) !== dedupeKey(swarm, { home }));
});

test("gradedRunKeys: a supplied home folds an output/ row exactly as its runs/ spelling", () => {
  const { home, processHome } = migrationHome();
  const outRow = row({ resultsDir: join(home, "output", "R", "X"), leaf: "L" });
  const runsKey = canonicalRunKey(join(home, "runs", "R", "X"), { home });
  ok(gradedRunKeys([outRow], { home }).has(runsKey));
  withProcessHome(processHome, () => {
    ok(!gradedRunKeys([outRow]).has(runsKey), "dropping home must key the output/ row by full path");
  });
});

test("replacementKey: case-only repository-local paths keep separate samples; a Swarm pair still folds", () => {
  const { home } = migrationHome();
  const repo = join(home, "repo");
  const upper = graded({ resultsDir: join(repo, "runs", "R", "X"), leaf: "L" });
  const lower = graded({ resultsDir: join(repo, "runs", "r", "x"), leaf: "L" });
  ok(dedupeKey(upper, { home }) !== dedupeKey(lower, { home }),
    "the replacement key must preserve case");
  equal(dedupe([upper, lower], { home }).length, 2);
  equal(aggregate([upper, lower], { aspect: "depth", home }).aspects[0].cells[0].n, 2);
  // A pre-move/post-move pair for one Swarm-home run shares one key.
  const before = graded({ resultsDir: join(home, ".swarm", "runs", "R", "X"), leaf: "L" });
  const after = graded({ resultsDir: join(home, ".swarm", "output", "R", "X"), leaf: "L" });
  equal(dedupeKey(before, { home }), dedupeKey(after, { home }));
});

test("overall: a supplied home dedupes a migrated pair", () => {
  const { home, processHome } = migrationHome();
  const pair = [
    graded({ resultsDir: join(home, "runs", "R", "X"), leaf: "L" }),
    graded({ resultsDir: join(home, "output", "R", "X"), leaf: "L" }),
  ];
  equal(overall(pair, { home }).cells[0].n, 1);
  withProcessHome(processHome, () => {
    equal(overall(pair, {}).cells[0].n, 2);
  });
});

test("frontier: a supplied home dedupes a migrated pair in both the overall and aspect branches", () => {
  const { home, processHome } = migrationHome();
  const make = (resultsDir) => graded({ resultsDir, leaf: "L" });
  const pair = [make(join(home, "runs", "R", "X")), make(join(home, "output", "R", "X"))];
  const single = [make(join(home, "output", "R", "X"))];
  const costs = [{ model: pair[0].model, mult: 1.0 }];
  const nOf = (rows) => rows.map((x) => x.n);
  deepEqual(nOf(frontier(pair, costs, { home })), nOf(frontier(single, costs, { home })),
    "the overall branch must forward home");
  deepEqual(nOf(frontier(pair, costs, { home, aspect: "depth" })), nOf(frontier(single, costs, { home, aspect: "depth" })),
    "the aggregate branch must forward home");
  // The process default is the negative control: dropping home double-counts.
  withProcessHome(processHome, () => {
    equal(frontier(pair, costs, {}).find((x) => x.model === pair[0].model).n, 2);
    equal(frontier(pair, costs, { aspect: "depth" }).find((x) => x.model === pair[0].model).n, 2);
  });
});

test("scores backfill-realmodel: a second run has nothing to do and writes no second backup", async () => {
  const dir = tmp();
  try {
    const home = join(dir, "home");
    const run = join(dir, "run-1");
    mkdirSync(join(run, "results"), { recursive: true });
    writeFileSync(join(run, "results", "citations.log"), streamJson("claude-sonnet-5"));
    const store = join(home, "model-scores.jsonl");
    mkdirSync(home, { recursive: true });
    writeFileSync(store, lines([row({ model: "sonnet", resultsDir: run, leaf: "citations" })]));

    equal((await runCliInProcess(["scores", "backfill-realmodel"], { cwd: dir, env: { SWARM_HOME: home } })).status, 0);
    const once = readFileSync(store, "utf8");
    const r = await runCliInProcess(["scores", "backfill-realmodel"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    equal(readFileSync(store, "utf8"), once);
    equal(readdirSync(home).filter((f) => f.startsWith("model-scores.jsonl.bak-")).length, 1, "the no-op run adds no backup");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
