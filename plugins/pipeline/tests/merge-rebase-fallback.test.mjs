// Step 0a rebase fallback — a branch that merged master into itself conflicts
// when its feature commit is replayed on top of master, but a 3-way squash
// applies cleanly. Step 0a must abort the rebase, probe
// `git merge-tree --write-tree <target> <branch>`, and pass with a note when
// the probe is clean; a real conflict still gets the BLOCKER.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { step0aRebase, runGit } from "../skills/merge/scripts/rebase.mjs";

async function captureStderr(fn) {
  const chunks = [];
  const orig = process.stderr.write;
  process.stderr.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const value = await fn();
    return { value, stderr: chunks.join("") };
  } finally {
    process.stderr.write = orig;
  }
}

// A project on master plus `autonomous/feat-x` checked out in a linked worktree,
// one commit ahead with a conflicting edit on shared.txt.
function makeRepo(t) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-fallback-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  runGit(["init", "-q", "-b", "master"], projectDir);
  runGit(["config", "user.email", "test@example.com"], projectDir);
  runGit(["config", "user.name", "Test"], projectDir);
  writeFileSync(join(projectDir, "README.md"), "fixture\n");
  writeFileSync(join(projectDir, "shared.txt"), "base\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "seed"], projectDir);

  const wt = join(tmp, "wt");
  runGit(["worktree", "add", "-q", "-b", "autonomous/feat-x", wt, "master"], projectDir);
  return { tmp, projectDir, wt };
}

// A linked worktree's `.git` is a file, so ask git where its rebase state lives.
function rebaseInProgress(wt) {
  const path = resolve(wt, runGit(["rev-parse", "--git-path", "rebase-merge"], wt).stdout.trim());
  return existsSync(path);
}

function commitFile(dir, name, content, message) {
  writeFileSync(join(dir, name), content);
  runGit(["add", name], dir);
  runGit(["commit", "-q", "-m", message], dir);
}

test("step0a passes with a note when rebase conflicts but merge-tree is clean", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

  // Branch commit edits shared.txt; master edits the same line.
  commitFile(wt, "shared.txt", "feature\n", "feature edit");
  commitFile(wt, "feature.txt", "feature\n", "feature file");
  commitFile(projectDir, "shared.txt", "master\n", "master edit");

  // The branch merged master into itself, resolving the conflict to master's
  // version. Its net diff from master's merge-base is feature.txt only, so a
  // 3-way squash applies cleanly.
  const merge = runGit(["merge", "master"], wt, { check: false });
  ok(merge.code !== 0, "fixture: merging master into the branch must conflict");
  writeFileSync(join(wt, "shared.txt"), "master\n");
  runGit(["add", "shared.txt"], wt);
  runGit(["commit", "-q", "--no-edit", "-m", "merge master into branch"], wt);

  // Master advances after the merge so the merge-tree probe is a real 3-way.
  commitFile(projectDir, "other.txt", "other\n", "advance master");
  const probe = runGit(["merge-tree", "--write-tree", "master", branch], projectDir, { check: false });
  equal(probe.code, 0, `fixture: merge-tree probe must be clean:\n${probe.stdout}\n${probe.stderr}`);

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, true, `step 0a should pass on a clean 3-way probe; stderr:\n${stderr}`);
  ok(!stderr.includes("BLOCKER"), `clean fallback must not emit a BLOCKER:\n${stderr}`);
  ok(/3-way/i.test(stderr), `expected a stderr note that the squash takes the 3-way path:\n${stderr}`);

  // The rebase was aborted, not left half-applied on the branch.
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), branch);
  ok(!rebaseInProgress(wt), "rebase state must be aborted");
  equal(runGit(["status", "--porcelain"], wt).stdout.trim(), "");
  equal(runGit(["show", "HEAD:feature.txt"], wt).stdout, "feature\n");
});

test("step0a still emits BLOCKER: rebase conflict on a real conflict", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

  commitFile(wt, "shared.txt", "feature\n", "feature edit");
  commitFile(projectDir, "shared.txt", "master\n", "master edit");

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, false, `real conflict must fail step 0a; stderr:\n${stderr}`);
  ok(stderr.includes(`BLOCKER: rebase conflict in ${branch}`), `expected BLOCKER:\n${stderr}`);

  // The real-conflict path aborts the rebase and leaves the branch intact.
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), branch);
  ok(!rebaseInProgress(wt), "rebase state must be aborted");
  equal(runGit(["status", "--porcelain"], wt).stdout.trim(), "");
  equal(runGit(["show", "HEAD:shared.txt"], wt).stdout, "feature\n");
});
