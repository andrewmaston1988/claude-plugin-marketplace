// Step 7 (commit project). On Windows a wrong-case `git add` exits 0 and stages
// nothing, so step 7 must stage the plans dir by its on-disk-case path.
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  dirtyTreeVerdict, mergeWriteSet, parseArgs, partitionDirtyPaths, resetProjectHead, step7CommitProject,
} from "./merge.mjs";
import { runGit } from "./rebase.mjs";

test("parseArgs: --keep-open sets keepOpen", () => {
  equal(parseArgs(["--keep-open"]).keepOpen, true);
  equal(parseArgs([]).keepOpen, false);
});

// ── Dirty-tree pre-check ─────────────────────────────────────────────────────
// A shared checkout holds other sessions' edits; only paths the merge writes may block.

test("mergeWriteSet: covers the branch's changed files and the plan files it moves", (t) => {
  const { projectDir, plan } = makeProjectRepo(t);
  const base = runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim();
  runGit(["checkout", "-q", "-b", "feature"], projectDir);
  writeFileSync(join(projectDir, "touched.txt"), "x\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "feature"], projectDir);

  const set = mergeWriteSet(projectDir, ["feature"], base, { "autonomous/feat": plan });

  ok(set.has("touched.txt"));
  ok(set.has("repos/X/plans/feat.md"));
});

test("partitionDirtyPaths: a dirty path outside the write set is left untouched", () => {
  const { intersecting, unrelated } = partitionDirtyPaths(
    ["touched.txt", "notes.txt"], new Set(["touched.txt"]),
  );
  deepEqual(intersecting, ["touched.txt"]);
  deepEqual(unrelated, ["notes.txt"]);
});

test("dirtyTreeVerdict: an unrelated staged file blocks the merge", (t) => {
  const { projectDir } = makeProjectRepo(t);
  writeFileSync(join(projectDir, "unrelated.txt"), "staged\n");
  runGit(["add", "unrelated.txt"], projectDir);

  // The write set names only the paths this merge touches; the staged file is not one.
  const { blocking, unrelated } = dirtyTreeVerdict(projectDir, new Set(["touched.txt"]));

  ok(blocking.includes("unrelated.txt"), "a staged path must block even when unrelated");
  equal(unrelated.includes("unrelated.txt"), false, "staged paths are never passable");
});

// A real git repo tracking repos/X/plans/feat.md. Step 6 then renames the plan
// into complete/, leaving the deletion and the new file for step 7 to commit.
function makeProjectRepo(t) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-step7-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  runGit(["init", "-q"], projectDir);
  runGit(["config", "user.email", "test@example.com"], projectDir);
  runGit(["config", "user.name", "Test"], projectDir);
  const plan = join(projectDir, "repos", "X", "plans", "feat.md");
  mkdirSync(dirname(plan), { recursive: true });
  writeFileSync(plan, "# Plan: feat\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "fixture"], projectDir);
  return { tmp, projectDir, plan };
}

function movePlanToComplete(projectDir, plan) {
  const completeDir = join(projectDir, "repos", "X", "plans", "complete");
  mkdirSync(completeDir, { recursive: true });
  renameSync(plan, join(completeDir, "feat.md"));
}

test("step7 commits a moved plan in a nested in-repo plans dir", async (t) => {
  const { projectDir, plan } = makeProjectRepo(t);
  movePlanToComplete(projectDir, plan);

  const committed = await step7CommitProject(projectDir, ["autonomous/feat"], {
    plansDir: join(projectDir, "repos", "X", "plans"),
  });

  equal(committed, true);
  equal(runGit(["status", "--porcelain"], projectDir).stdout.trim(), "");
});

test("step7 commits only this merge's plan files, leaving another dirty plan alone", async (t) => {
  const { projectDir, plan } = makeProjectRepo(t);
  const other = join(projectDir, "repos", "X", "plans", "other.md");
  writeFileSync(other, "# Plan: other\n");
  runGit(["add", "repos/X/plans/other.md"], projectDir);
  runGit(["commit", "-q", "-m", "other plan"], projectDir);
  // Another session's edit in the same plans dir, dirty but unrelated to this merge.
  writeFileSync(other, "# Plan: other\n\nedited by another session\n");
  movePlanToComplete(projectDir, plan);

  const committed = await step7CommitProject(projectDir, ["autonomous/feat"], {
    plansDir: join(projectDir, "repos", "X", "plans"),
    planFiles: { "autonomous/feat": plan },
  });

  equal(committed, true);
  ok(runGit(["status", "--porcelain"], projectDir).stdout.includes("repos/X/plans/other.md"),
    "another session's dirty plan stays uncommitted");
  const names = runGit(["show", "--name-only", "--format=", "--no-renames", "HEAD"], projectDir).stdout;
  equal(names.includes("other.md"), false, "the unrelated plan is not in the commit");
  ok(names.includes("repos/X/plans/complete/feat.md"), "the merged plan move is committed");
});

test("resetProjectHead: an unrelated unstaged file survives a failed merge's rollback", (t) => {
  const { projectDir } = makeProjectRepo(t);
  const notes = join(projectDir, "notes.txt");
  writeFileSync(notes, "base\n");
  runGit(["add", "notes.txt"], projectDir);
  runGit(["commit", "-q", "-m", "notes"], projectDir);
  const preSha = runGit(["rev-parse", "HEAD"], projectDir).stdout.trim();

  // Simulate the squash commit a failed merge left behind, plus an unrelated edit.
  writeFileSync(join(projectDir, "merged.txt"), "merged\n");
  runGit(["add", "merged.txt"], projectDir);
  runGit(["commit", "-q", "-m", "squash"], projectDir);
  writeFileSync(notes, "local edit\n");

  equal(resetProjectHead(projectDir, preSha), true);
  equal(runGit(["rev-parse", "HEAD"], projectDir).stdout.trim(), preSha, "head is restored");
  equal(readFileSync(notes, "utf8"), "local edit\n", "unrelated unstaged edit survives");
  equal(existsSync(join(projectDir, "merged.txt")), false, "the merge commit is rolled back");
});

test("step7 commits a nested move when the plans dir is spelled in the wrong case", { skip: process.platform !== "win32" }, async (t) => {
  const { projectDir, plan } = makeProjectRepo(t);
  movePlanToComplete(projectDir, plan);

  const committed = await step7CommitProject(projectDir, ["autonomous/feat"], {
    plansDir: join(projectDir, "repos", "x", "plans"),
  });

  equal(committed, true);
  equal(runGit(["status", "--porcelain"], projectDir).stdout.trim(), "");
});

test("step7 skips a plans dir outside the project repo", async (t) => {
  const { tmp, projectDir } = makeProjectRepo(t);
  const externalPlans = join(tmp, "external-plans");
  mkdirSync(externalPlans, { recursive: true });
  writeFileSync(join(externalPlans, "feat.md"), "# Plan: feat\n");

  const write = process.stdout.write;
  let out = "";
  process.stdout.write = (chunk, ...rest) => {
    out += String(chunk);
    return write.call(process.stdout, chunk, ...rest);
  };
  t.after(() => { process.stdout.write = write; });

  const committed = await step7CommitProject(projectDir, ["autonomous/feat"], {
    plansDir: externalPlans,
  });

  equal(committed, false);
  ok(out.includes("is outside projectDir"));
  equal(runGit(["status", "--porcelain"], projectDir).stdout.trim(), "");
});
