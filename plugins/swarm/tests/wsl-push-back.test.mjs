import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, notEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prunePushed, pushBack, readWslRecord } from "../src/wsl/push-back.mjs";

const RUN = "swarm/r1/";

function root() {
  return mkdtempSync(join(tmpdir(), "swarm-push-back-"));
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function refOf(dir, branch) {
  const r = spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: dir, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

// A logical repo with one commit, and a physical clone of it.
function fixture() {
  const base = root();
  const logical = join(base, "logical");
  mkdirSync(logical);
  git(logical, ["init", "-q"]);
  git(logical, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const physical = join(base, "physical");
  git(base, ["clone", "-q", logical, physical]);
  const resultsDir = join(base, "run", "results");
  mkdirSync(resultsDir, { recursive: true });
  const rec = { host: "wsl:test", pathMap: [{ logical, physical, head: null, snapshot: null }], pushed: {}, failures: [] };
  return { base, logical, physical, resultsDir, rec };
}

function tree(resultsDir, name, repo, branch) {
  mkdirSync(join(resultsDir, "trees"), { recursive: true });
  writeFileSync(join(resultsDir, "trees", `${name}.json`), JSON.stringify({ name, path: repo, branch, repo, state: "ready" }));
}

function commitOnNewBranch(dir, branch, message) {
  git(dir, ["checkout", "-q", "-B", branch]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

// A commit on top of `parent` made without checking anything out.
function commitOn(dir, parent, message) {
  const tree = git(dir, ["rev-parse", `${parent}^{tree}`]);
  return git(dir, ["commit-tree", tree, "-p", parent, "-m", message]);
}

test("a new branch is pushed and recorded", () => {
  const f = fixture();
  const tip = commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(failed, []);
  deepEqual(pushed, [{ branch: "swarm/r1/a", sha: tip }]);
  equal(f.rec.pushed["swarm/r1/a"], tip);
  equal(refOf(f.logical, "swarm/r1/a"), tip);
});

test("a tree recorded at a subdirectory of the clone is pushed through the clone", () => {
  const f = fixture();
  const tip = commitOnNewBranch(f.physical, "swarm/r1/sub", "leaf sub");
  tree(f.resultsDir, "sub", `${f.physical}/packages/app`, "swarm/r1/sub");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(failed, []);
  deepEqual(pushed, [{ branch: "swarm/r1/sub", sha: tip }]);
  equal(refOf(f.logical, "swarm/r1/sub"), tip);
});

test("a tree under no mapped clone is recorded as a failure, not skipped", () => {
  const f = fixture();
  const stray = join(f.base, "stray");
  git(f.base, ["clone", "-q", f.logical, stray]);
  commitOnNewBranch(stray, "swarm/r1/stray", "leaf stray");
  tree(f.resultsDir, "stray", stray, "swarm/r1/stray");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(pushed, []);
  equal(failed.length, 1);
  match(failed[0].reason, /under no mapped clone/);
  deepEqual(f.rec.failures.map((x) => x.branch), ["swarm/r1/stray"]);
  equal(refOf(f.logical, "swarm/r1/stray"), null);
});

test("a tree in a repo the run used in place is neither pushed nor failed", () => {
  const f = fixture();
  commitOnNewBranch(f.logical, "swarm/r1/here", "leaf here");
  tree(f.resultsDir, "here", f.logical, "swarm/r1/here");
  const here = { logical: f.logical, physical: f.logical, head: null, snapshot: null };
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN, inPlace: [here] });
  deepEqual(pushed, []);
  deepEqual(failed, []);
});

test("a --force rewrite of a run branch goes through the lease", () => {
  const f = fixture();
  const first = commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  git(f.physical, ["commit", "-q", "--amend", "--allow-empty", "-m", "leaf a rewritten"]);
  const rewritten = git(f.physical, ["rev-parse", "HEAD"]);
  notEqual(rewritten, first);
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(failed, []);
  deepEqual(pushed, [{ branch: "swarm/r1/a", sha: rewritten }]);
  equal(refOf(f.logical, "swarm/r1/a"), rewritten);
  equal(f.rec.pushed["swarm/r1/a"], rewritten);
});

test("a named branch with commits swarm did not push is refused", () => {
  const f = fixture();
  const base = git(f.logical, ["rev-parse", "HEAD"]);
  const theirs = commitOn(f.logical, base, "written in the logical repo");
  git(f.logical, ["update-ref", "refs/heads/feature/x", theirs]);
  commitOnNewBranch(f.physical, "feature/x", "written in the clone");
  tree(f.resultsDir, "x", f.physical, "feature/x");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(pushed, []);
  equal(failed[0].branch, "feature/x");
  match(failed[0].reason, /not pushed by swarm/);
  equal(refOf(f.logical, "feature/x"), theirs);
  equal(f.rec.pushed["feature/x"], undefined);
});

test("a branch checked out in a logical worktree is refused and recorded", () => {
  const f = fixture();
  const base = git(f.logical, ["rev-parse", "HEAD"]);
  git(f.logical, ["branch", "swarm/r1/a", base]);
  git(f.logical, ["worktree", "add", "-q", join(f.base, "wt"), "swarm/r1/a"]);
  commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(pushed, []);
  equal(failed[0].branch, "swarm/r1/a");
  match(failed[0].reason, /checked out/);
  deepEqual(f.rec.failures.map((x) => x.branch), ["swarm/r1/a"]);
  equal(refOf(f.logical, "swarm/r1/a"), base);
});

test("a branch moved on Windows after the push survives the lease", () => {
  const f = fixture();
  const pushedTip = commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  const moved = commitOn(f.logical, pushedTip, "moved in the logical repo");
  git(f.logical, ["update-ref", "refs/heads/swarm/r1/a", moved]);
  git(f.physical, ["commit", "-q", "--amend", "--allow-empty", "-m", "leaf a rewritten"]);
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(pushed, []);
  match(failed[0].reason, /moved/);
  equal(refOf(f.logical, "swarm/r1/a"), moved);
  equal(f.rec.pushed["swarm/r1/a"], pushedTip);
});

test("prunePushed keeps a branch someone moved", () => {
  const f = fixture();
  const pushedTip = commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  const moved = commitOn(f.logical, pushedTip, "moved in the logical repo");
  git(f.logical, ["update-ref", "refs/heads/swarm/r1/a", moved]);
  const { deleted, kept } = prunePushed(f.rec, ["swarm/r1/a"]);
  deepEqual(deleted, []);
  deepEqual(kept.map((k) => k.branch), ["swarm/r1/a"]);
  equal(refOf(f.logical, "swarm/r1/a"), moved);
});

test("prunePushed deletes a pushed branch nobody has moved", () => {
  const f = fixture();
  commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  const { deleted, kept } = prunePushed(f.rec, ["swarm/r1/a"]);
  deepEqual(kept, []);
  deepEqual(deleted, ["swarm/r1/a"]);
  equal(refOf(f.logical, "swarm/r1/a"), null);
  equal(f.rec.pushed["swarm/r1/a"], undefined);
});

test("a fast-forward of a branch outside the run prefix is pushed but not recorded", () => {
  const f = fixture();
  const base = git(f.logical, ["rev-parse", "HEAD"]);
  git(f.logical, ["update-ref", "refs/heads/feature/x", base]);
  const tip = commitOnNewBranch(f.physical, "feature/x", "fast-forward feature/x");
  tree(f.resultsDir, "x", f.physical, "feature/x");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(failed, []);
  deepEqual(pushed, [{ branch: "feature/x", sha: tip }]);
  equal(refOf(f.logical, "feature/x"), tip);
  equal(f.rec.pushed["feature/x"], undefined);
  const { deleted, kept } = prunePushed(f.rec, ["feature/x"]);
  deepEqual(deleted, []);
  deepEqual(kept.map((k) => k.branch), ["feature/x"]);
  match(kept[0].reason, /not pushed by swarm/);
  equal(refOf(f.logical, "feature/x"), tip);
});

test("two physical repos with the same branch name are each pushed to their own logical repo", () => {
  const f = fixture();
  const logical2 = join(f.base, "logical2");
  mkdirSync(logical2);
  git(logical2, ["init", "-q"]);
  git(logical2, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const physical2 = join(f.base, "physical2");
  git(f.base, ["clone", "-q", logical2, physical2]);
  f.rec.pathMap.push({ logical: logical2, physical: physical2, head: null, snapshot: null });
  const tip1 = commitOnNewBranch(f.physical, "swarm/r1/a", "leaf a in the first repo");
  const tip2 = commitOnNewBranch(physical2, "swarm/r1/a", "leaf a in the second repo");
  tree(f.resultsDir, "a", f.physical, "swarm/r1/a");
  tree(f.resultsDir, "b", physical2, "swarm/r1/a");
  const { pushed, failed } = pushBack(f.resultsDir, f.rec, { runPrefix: RUN });
  deepEqual(failed, []);
  deepEqual(pushed.map((p) => p.sha).sort(), [tip1, tip2].sort());
  equal(refOf(f.logical, "swarm/r1/a"), tip1);
  equal(refOf(logical2, "swarm/r1/a"), tip2);
});

test("a corrupt wsl.json throws", () => {
  const f = fixture();
  writeFileSync(join(f.resultsDir, "wsl.json"), "{ not json");
  throws(() => readWslRecord(f.resultsDir), /wsl\.json.*fix or delete it/);
});
