// CLI rows for the 500-line bar: how a crossing is DERIVED from real git trees.
// `check-file-size.test.mjs` owns the pure predicate rule; these drive the
// staged and `--against` adapters that feed it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { commitAll, git, makeRepo, runChecker, writeLines } from "./check-file-size-fixture.mjs";

test("staged growth across the bar fails with exit 1", (t) => {
  const repo = makeRepo(t);
  writeLines(repo, "a.mjs", 499);
  commitAll(repo, "seed");
  writeLines(repo, "a.mjs", 874);
  git(repo, "add", "-A");

  const r = runChecker(repo);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /a\.mjs/);
  assert.match(r.stderr, /499 -> 874/);
});

test("--against catches a crossing made in one commit", (t) => {
  const repo = makeRepo(t);
  writeLines(repo, "a.mjs", 499);
  commitAll(repo, "seed");
  const base = git(repo, "rev-parse", "HEAD").trim();
  writeLines(repo, "a.mjs", 874);
  commitAll(repo, "grow");

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /499 -> 874/);
});

test("--against reports both a crossing and subsequent growth", (t) => {
  const repo = makeRepo(t);
  writeLines(repo, "a.mjs", 499);
  commitAll(repo, "seed");
  const base = git(repo, "rev-parse", "HEAD").trim();
  writeLines(repo, "a.mjs", 700);
  commitAll(repo, "mid");
  writeLines(repo, "a.mjs", 874);
  commitAll(repo, "grow");

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /499 -> 700/);
  assert.match(r.stderr, /700 -> 874/);
});

test("a rename that grows across the bar fails under its new path", (t) => {
  const repo = makeRepo(t);
  writeLines(repo, "old.mjs", 490);
  commitAll(repo, "seed");
  git(repo, "mv", "old.mjs", "moved.mjs");
  writeLines(repo, "moved.mjs", 874);
  git(repo, "add", "-A");

  const r = runChecker(repo);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /moved\.mjs/);
  assert.doesNotMatch(r.stderr, /^ {2}old\.mjs/m, r.stderr);
  assert.match(r.stderr, /490 -> 874/);
});

test("--against fails on an intermediate peak even after the file shrinks", (t) => {
  const repo = makeRepo(t);
  writeLines(repo, "a.mjs", 499);
  commitAll(repo, "seed");
  const base = git(repo, "rev-parse", "HEAD").trim();
  writeLines(repo, "a.mjs", 700);
  commitAll(repo, "peak");
  writeLines(repo, "a.mjs", 480);
  commitAll(repo, "settle");

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /499 -> 700/);
  assert.doesNotMatch(r.stderr, /700 -> 480/);
});

// --- Merging the base into a feature is not the feature's growth ----------
//
// The walk includes the merge commit and compares it with the feature-side
// parent, so upstream growth that simply arrives through the merge looks like
// a crossing the feature made. A feature is charged only for growth its own
// commits made; the baseline for a merge is what the largest parent already
// had, so an edit made WHILE resolving still counts.

/** The merge commit's first-parent view of a file changed on both sides. */
function mergeBaseIntoFeature(t, { baseLines, featureLines, resolvedLines = null }) {
  const repo = makeRepo(t);
  writeLines(repo, "wizard.mjs", 400);
  writeLines(repo, "seed.mjs", 5);
  commitAll(repo, "seed");
  const fork = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "feature");
  writeLines(repo, "wizard.mjs", featureLines);
  writeLines(repo, "feature.mjs", 20);
  commitAll(repo, "feature work");

  git(repo, "checkout", "-q", "-b", "upstream", fork);
  writeLines(repo, "wizard.mjs", baseLines);
  writeLines(repo, "upstream.mjs", 7);
  commitAll(repo, "upstream grows wizard");
  const base = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "feature");
  const merge = spawnSync("git", ["merge", "--no-ff", "-m", "merge base", base], {
    cwd: repo,
    encoding: "utf8",
  });
  if (resolvedLines !== null) {
    assert.equal(merge.status, 1, `the setup must conflict: ${merge.stdout}${merge.stderr}`);
    writeLines(repo, "wizard.mjs", resolvedLines);
    commitAll(repo, "resolve the merge");
  } else {
    assert.equal(merge.status, 0, `the setup must merge cleanly: ${merge.stdout}${merge.stderr}`);
  }
  return { repo, base };
}

test("--against does not charge a feature for growth that arrived from the base", (t) => {
  // Upstream takes wizard 400 -> 700 after the feature forked; the feature then
  // merges the base in. The 400 -> 700 pair belongs to the base, not to us.
  const { repo, base } = mergeBaseIntoFeature(t, { baseLines: 700, featureLines: 400 });

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /wizard\.mjs/, r.stderr);
});

test("--against still fails a feature commit integrated by a base merge", (t) => {
  const repo = makeRepo(t);
  writeLines(repo, "app.mjs", 499);
  writeLines(repo, "seed.mjs", 5);
  commitAll(repo, "seed");
  const fork = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "feature");
  writeLines(repo, "app.mjs", 600);
  commitAll(repo, "feature crosses the bar");
  git(repo, "checkout", "-q", "-b", "upstream", fork);
  writeLines(repo, "upstream.mjs", 7);
  commitAll(repo, "upstream work");
  const base = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "feature");
  git(repo, "merge", "-q", "--no-ff", "-m", "merge base", base);

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /app\.mjs: 499 -> 600/, r.stderr);
});

test("--against still fails growth made by resolving a merge", (t) => {
  // Feature 420, base 700, resolution 900: the 500 lines the resolution added
  // beyond the largest parent are the feature's own edit.
  const { repo, base } = mergeBaseIntoFeature(t, {
    baseLines: 700,
    featureLines: 420,
    resolvedLines: 900,
  });

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /wizard\.mjs: 700 -> 900/, r.stderr);
});

test("--against charges feature growth in the PR's synthetic merge checkout", (t) => {
  // `actions/checkout` on `pull_request` checks out refs/pull/N/merge, so HEAD
  // is a merge whose FIRST parent is the base tip and whose second is the PR
  // head. The feature's commits are not on the first-parent chain, so the merge
  // itself must carry their charge -- while base-side growth still must not
  // count.
  const repo = makeRepo(t);
  writeLines(repo, "app.mjs", 499);
  writeLines(repo, "wizard.mjs", 400);
  commitAll(repo, "seed");
  const fork = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "feature");
  writeLines(repo, "app.mjs", 600);
  commitAll(repo, "feature crosses the bar");

  git(repo, "checkout", "-q", "-b", "upstream", fork);
  writeLines(repo, "wizard.mjs", 700);
  commitAll(repo, "upstream grows wizard");
  const base = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "pr-merge", base);
  git(repo, "merge", "-q", "--no-ff", "-m", "PR merge", "feature");

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /app\.mjs: 499 -> 600/, r.stderr);
  assert.doesNotMatch(r.stderr, /wizard\.mjs/, r.stderr);
});

test("--against charges a merge of a branch that is not on the base", (t) => {
  // A sibling branch, never on the base, grows wizard past the bar and is
  // merged into the feature. That growth is part of this change, not the
  // base's, so it is still charged at the merge that brings it in.
  const repo = makeRepo(t);
  writeLines(repo, "wizard.mjs", 400);
  writeLines(repo, "seed.mjs", 5);
  commitAll(repo, "seed");
  const fork = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "sibling", fork);
  writeLines(repo, "wizard.mjs", 700);
  commitAll(repo, "sibling grows wizard");

  git(repo, "checkout", "-q", "-b", "feature", fork);
  writeLines(repo, "feature.mjs", 20);
  commitAll(repo, "feature work");
  git(repo, "merge", "-q", "--no-ff", "-m", "merge sibling", "sibling");

  const r = runChecker(repo, "--against", fork);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /wizard\.mjs: 400 -> 700/, r.stderr);
});
