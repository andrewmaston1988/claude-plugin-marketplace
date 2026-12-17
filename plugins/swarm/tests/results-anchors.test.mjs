// Lane test for the anchor helpers results.mjs owns: one recognition predicate,
// four questions (key, replacement key, filesystem swap, stored-dir resolution).
// Kept in its own file so the fold does not fight the scores/results test lanes.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, notEqual, ok } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { anchorPath, replacementKey, swapAnchor, resolveStoredRunDir } from "../src/results.mjs";

// A custom-named home, never `.swarm`, so the prefix clause is what recognises it
// and a dropped `{ home }` cannot be masked by the `.swarm` parent clause.
const HOME = "/fixture/fixture-home";

test("anchorPath: both spellings under the current home fold to the same tail", () => {
  equal(anchorPath(`${HOME}/runs/R/X`, { home: HOME }), "R/X");
  equal(anchorPath(`${HOME}/output/R/X`, { home: HOME }), "R/X");
  // Any machine's `.swarm` runs anchor folds, whatever `home` says.
  equal(anchorPath("/other/machine/.swarm/runs/R/X", { home: HOME }), "R/X");
  // `output` under a `.swarm` parent is recognised the same way.
  equal(anchorPath("/other/machine/.swarm/output/R/X", { home: HOME }), "R/X");
  equal(anchorPath("C:\\Users\\a\\.swarm\\output\\R\\X", { home: HOME }), "R/X");
});

test("anchorPath: a repository-local output/ keeps its own key; a repository-local runs/ still folds", () => {
  equal(anchorPath("/repo/output/R/X", { home: HOME }), "/repo/output/R/X");
  // The documented grading exception: `runs` folds unconditionally.
  equal(anchorPath("/repo/runs/R/X", { home: HOME }), "R/X");
  // The process default (isolate-home's SWARM_HOME) is not this custom home either.
  equal(anchorPath("/repo/output/R/X"), "/repo/output/R/X");
});

test("anchorPath: output/ folds only when recognised, never merely because it is named output", () => {
  equal(anchorPath(`${HOME}/nested/output/R/X`, { home: HOME }), `${HOME}/nested/output/R/X`);
  equal(anchorPath("/somewhere/else/output/R/X", { home: HOME }), "/somewhere/else/output/R/X");
});

test("anchorPath: separators normalise, trailing separators strip, case is preserved", () => {
  equal(anchorPath(`${HOME}/runs\\R\\X/`, { home: HOME }), "R/X");
  equal(anchorPath("/repo/output/R/X/", { home: HOME }), "/repo/output/R/X");
  equal(anchorPath("/repo/output/Mixed/Case", { home: HOME }), "/repo/output/Mixed/Case");
});

test("anchorPath: null guard keeps today's canonicalRunKey contract", () => {
  for (const bad of [null, undefined, 42, "", "   ", "."]) equal(anchorPath(bad, { home: HOME }), null);
});

test("replacementKey: the two Swarm spellings share one key and repository-local paths keep theirs", () => {
  equal(replacementKey(`${HOME}/runs/R/X`, { home: HOME }), "R/X");
  equal(replacementKey(`${HOME}/output/R/X`, { home: HOME }), "R/X");
  equal(replacementKey(`${HOME}/runs/R/X`, { home: HOME }), replacementKey(`${HOME}/output/R/X`, { home: HOME }));
  // A repository-local output/ is never folded into a Swarm-home run.
  equal(replacementKey("/repo/output/R/X", { home: HOME }), "/repo/output/R/X");
  notEqual(replacementKey("/repo/output/R/X", { home: HOME }), replacementKey(`${HOME}/output/R/X`, { home: HOME }));
  // A repository-local runs/ is not folded either: replacement needs recognition.
  equal(replacementKey("/repo/runs/R/X", { home: HOME }), "/repo/runs/R/X");
  notEqual(replacementKey("/repo/runs/R/X", { home: HOME }), replacementKey(`${HOME}/runs/R/X`, { home: HOME }));
});

test("replacementKey: case is preserved, so case-only repository-local paths stay two samples", () => {
  notEqual(replacementKey("/repo/runs/R/X", { home: HOME }), replacementKey("/repo/runs/r/x", { home: HOME }));
  notEqual(replacementKey("/repo/output/R/X", { home: HOME }), replacementKey("/repo/output/r/x", { home: HOME }));
  equal(replacementKey("/repo/output/R/X", { home: HOME }), "/repo/output/R/X");
  // The Swarm-home pair still shares one key across the move.
  equal(replacementKey(`${HOME}/runs/Mixed/Case`, { home: HOME }), replacementKey(`${HOME}/output/Mixed/Case`, { home: HOME }));
});

test("swapAnchor: a recognised anchor swaps spelling and everything else is untouched", () => {
  equal(swapAnchor(`${HOME}/runs/R/X`, { home: HOME }), `${HOME}/output/R/X`);
  equal(swapAnchor(`${HOME}/output/R/X`, { home: HOME }), `${HOME}/runs/R/X`);
  equal(swapAnchor("C:\\Users\\a\\.swarm\\runs\\R\\X", { home: HOME }), "C:\\Users\\a\\.swarm\\output\\R\\X");
  equal(swapAnchor(`${HOME}/output/R/X/`, { home: HOME }), `${HOME}/runs/R/X/`);
  // Repository-local anchors are never swapped.
  equal(swapAnchor("/repo/runs/R/X", { home: HOME }), "/repo/runs/R/X");
  equal(swapAnchor("/repo/output/R/X", { home: HOME }), "/repo/output/R/X");
});

test("resolveStoredRunDir: an existing spelling wins, a moved run resolves through the swap", () => {
  const tmp = mkdtempSync(join(tmpdir(), "swarm-anchor-"));
  try {
    const home = join(tmp, ".swarm");
    const stored = join(home, "runs", "R", "X");
    const moved = join(home, "output", "R", "X");
    mkdirSync(stored, { recursive: true });
    equal(resolveStoredRunDir(stored, { home }), stored, "the existing spelling is returned untouched");
    mkdirSync(moved, { recursive: true });
    equal(resolveStoredRunDir(stored, { home }), stored, "p is tried first");
    rmSync(stored, { recursive: true, force: true });
    equal(resolveStoredRunDir(stored, { home }), moved, "the anchor swap finds the migrated dir");
    equal(resolveStoredRunDir(join(home, "runs", "R", "missing"), { home }), null, "nothing exists -> null");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveStoredRunDir: a repository-local runs/ row is never repaired from an unrelated output/ twin", () => {
  const tmp = mkdtempSync(join(tmpdir(), "swarm-anchor-repo-"));
  try {
    const home = join(tmp, ".swarm");
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "output", "R", "X"), { recursive: true });
    equal(resolveStoredRunDir(join(repo, "runs", "R", "X"), { home }), null);
    ok(!resolveStoredRunDir(join(repo, "runs", "R", "X"), { home }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
