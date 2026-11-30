// merge.test.mjs — step 7 (commit project) contract.
//
// Step 7 stages the plans directory by its repo-relative path, in on-disk case.
// A wrong-case path exits 0 from `git add` on Windows and stages nothing, so the
// following commit throws on an empty index. These tests pin the nested in-repo
// case, the win32 wrong-case case, and the external plans dir that must be left
// to its own repo.
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { step7CommitProject } from "./merge.mjs";
import { runGit } from "./rebase.mjs";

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
