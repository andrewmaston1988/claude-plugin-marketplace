// Step 7 (commit project). On Windows a wrong-case `git add` exits 0 and stages
// nothing, so step 7 must stage the plans dir by its on-disk-case path.
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { mergeWriteSet, parseArgs, partitionDirtyPaths, step7CommitProject } from "./merge.mjs";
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
