// CLI rows for the 500-line bar: how a crossing is DERIVED from real git trees.
// `check-file-size.test.mjs` owns the pure predicate rule; these drive the
// staged and `--against` adapters that feed it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { collectRows, nameStatus, readBlob } from "./check-file-size.mjs";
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
// A merge is measured against its first parent and any other parent the base
// already contains, so upstream growth arriving through the merge is not
// charged while the feature's own commits and resolution edits still are.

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
  assert.equal(r.stderr.match(/app\.mjs: 499 -> 600/g).length, 1, r.stderr);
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
  // head. The walk reaches the feature's commits off that second parent, while
  // base-side growth still must not count.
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

test("--against walks the PR's off-base commits in the synthetic merge checkout", (t) => {
  // HEAD is the synthetic merge, so its first-parent chain is the base alone.
  // The PR's commits hang off the second parent and must be walked too, or a
  // file that grew past the bar and shrank again before the merge reads clean.
  const repo = makeRepo(t);
  writeLines(repo, "app.mjs", 400);
  commitAll(repo, "seed");
  const fork = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "feature");
  writeLines(repo, "app.mjs", 780);
  commitAll(repo, "feature grows app past the bar");
  writeLines(repo, "app.mjs", 480);
  commitAll(repo, "feature shrinks app back");

  git(repo, "checkout", "-q", "-b", "upstream", fork);
  writeLines(repo, "upstream.mjs", 7);
  commitAll(repo, "upstream work");
  const base = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "pr-merge", base);
  git(repo, "merge", "-q", "--no-ff", "-m", "PR merge", "feature");

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /app\.mjs: 400 -> 780/, r.stderr);
});

test("--against does not charge a commit whose change the base already holds", (t) => {
  // The PR was squash-merged: the base tree already contains the growth, as a
  // different commit. CI's synthetic merge then has the base tip as its first
  // parent and the original feature commit off its second, and the merge tree
  // equals the base tree. The 400 -> 780 change is already on the base, so it
  // is not this PR's growth -- the base paid for those lines.
  const repo = makeRepo(t);
  writeLines(repo, "app.mjs", 400);
  writeLines(repo, "seed.mjs", 5);
  commitAll(repo, "seed");
  const fork = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "feature");
  writeLines(repo, "app.mjs", 780);
  commitAll(repo, "feature grows app past the bar");

  git(repo, "checkout", "-q", "-b", "upstream", fork);
  writeLines(repo, "app.mjs", 780);
  commitAll(repo, "squash the feature onto the base");
  const base = git(repo, "rev-parse", "HEAD").trim();

  git(repo, "checkout", "-q", "-b", "pr-merge", base);
  git(repo, "merge", "-q", "--no-ff", "-m", "PR merge", "feature");
  assert.equal(git(repo, "diff", "--stat", base, "HEAD").trim(), "", "the fixture must leave base and merge identical");

  const r = runChecker(repo, "--against", base);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /app\.mjs/, r.stderr);
});

test("--against reads each merge-row blob once, reusing the loaded content and the base", (t) => {
  const { repo, base } = mergeBaseIntoFeature(t, {
    baseLines: 700,
    featureLines: 420,
    resolvedLines: 900,
  });
  const head = git(repo, "rev-parse", "HEAD").trim();

  const reads = [];
  collectRows({
    base,
    cwd: repo,
    // Measure only the merge row: the second parent's own pair runs a different
    // comparison against the base, which is not the duplication this pins.
    _nameStatus: (refs, cwd) => (refs.includes(head) ? nameStatus(refs, cwd) : []),
    _readBlob: (ref, path, cwd) => {
      reads.push({ ref, path });
      return readBlob(ref, path, cwd);
    },
  });

  const count = (ref, path) => reads.filter((r) => r.ref === ref && r.path === path).length;
  const seen = JSON.stringify(reads);
  assert.equal(count(head, "wizard.mjs"), 1, `the merge content was fetched twice: ${seen}`);
  assert.equal(count(base, "wizard.mjs"), 1, `the base was read again for the baseline: ${seen}`);
  assert.equal(count(head, "upstream.mjs"), 1, `the landed check re-fetched the content it already had: ${seen}`);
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
