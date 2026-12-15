// plan-files.test.mjs — isExternalPath unit tests.
//
// Verifies the external-path skip predicate added to verifyPlanFilesInDiff:
//   - HOME-relative shorthands (~/  $HOME/  ${HOME}/) → external
//   - Absolute path that normalizePlanPath couldn't reduce → external
//   - Relative in-project paths → not external (regression guard)
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { ok, equal, deepEqual } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { step2VerifyDone, isExternalPath, branchPlanPath, step3UpdateStatus, step6MovePlans } from "./plan-files.mjs";
import * as planFiles from "./plan-files.mjs";
import { runGit } from "./rebase.mjs";
import { loadPipelineConfig } from "../../../src/pipeline-config.mjs";

test("step2 reads the plan in the registered project's feature worktree", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectRoot = join(tmp, "checkout");
  const plansDir = join(tmp, ".worktrees", "registered-project", "feature", "plans");
  mkdirSync(plansDir, { recursive: true });
  writeFileSync(join(plansDir, "feature.md"), "- Run the feature (needs testing)\n");

  const blockers = await step2VerifyDone(null, { "autonomous/feature": null }, projectRoot, "registered-project");

  equal(blockers.length, 1);
  ok(blockers[0].includes("plan has (needs testing) items"));
});

// ── Self-hosted plans ─────────────────────────────────────────────────────────
// A plan that lives inside the merged repo at repos/X/plans/feat.md. The branch
// copy is <root_parent>/.worktrees/proj/feat/repos/X/plans/feat.md, which is
// where featureWorktreePath puts project 'proj', feature 'feat'.

const PLAN_TEXT = [
  "# Plan: feat",
  "",
  "## Current Status",
  "",
  "not started",
  "",
  "## Files Changed",
  "",
  "- `repos/X/plans/feat.md`",
  "",
].join("\n");

function makeFixture(t, { planText = PLAN_TEXT } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-plan-files-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectRoot = join(tmp, "checkout");
  const mainCopy = join(projectRoot, "repos", "X", "plans", "feat.md");
  mkdirSync(dirname(mainCopy), { recursive: true });
  writeFileSync(mainCopy, planText);
  const wt = join(tmp, ".worktrees", "proj", "feat");
  return { tmp, projectRoot, mainCopy, wt };
}

// Create the branch copy and commit it, so step 3's git add+commit has a repo.
function initWorktreeRepo(t, wt, planText = PLAN_TEXT) {
  const branchCopy = join(wt, "repos", "X", "plans", "feat.md");
  mkdirSync(dirname(branchCopy), { recursive: true });
  writeFileSync(branchCopy, planText);
  runGit(["init", "-q"], wt);
  runGit(["config", "user.email", "test@example.com"], wt);
  runGit(["config", "user.name", "Test"], wt);
  runGit(["add", "-A"], wt);
  runGit(["commit", "-q", "-m", "fixture"], wt);
  return branchCopy;
}

test("branchPlanPath: nested in-repo plan resolves to the branch copy", (t) => {
  const { projectRoot, mainCopy, wt } = makeFixture(t);
  const branchCopy = join(wt, "repos", "X", "plans", "feat.md");
  mkdirSync(dirname(branchCopy), { recursive: true });
  writeFileSync(branchCopy, PLAN_TEXT);

  const got = branchPlanPath(projectRoot, "proj", "feat", mainCopy);

  ok(got, "expected the worktree copy, got null");
  equal(realpathSync.native(got), realpathSync.native(branchCopy));
});

test("step3 commits the in-repo plan on the branch and leaves the main copy byte-identical", async (t) => {
  const { projectRoot, mainCopy, wt } = makeFixture(t);
  initWorktreeRepo(t, wt);
  const before = readFileSync(mainCopy);

  await step3UpdateStatus({ "autonomous/feat": mainCopy }, projectRoot, "proj", { mergeDate: "2026-11-30" });

  deepEqual(readFileSync(mainCopy), before);
  equal(runGit(["log", "-1", "--format=%s"], wt).stdout.trim(), "[merge] update feat Current Status post-test");
  ok(runGit(["show", "HEAD:repos/X/plans/feat.md"], wt).stdout.includes("✓ Merged 2026-11-30"));
});

test("step3 leaves an in-repo plan's main copy untouched when there is no branch copy", async (t) => {
  const { projectRoot, mainCopy } = makeFixture(t);
  const before = readFileSync(mainCopy);

  await step3UpdateStatus({ "autonomous/feat": mainCopy }, projectRoot, "proj", { mergeDate: "2026-11-30" });

  deepEqual(readFileSync(mainCopy), before);
});

test("step2 --skip-testing leaves an in-repo plan's main copy untouched when there is no branch copy", async (t) => {
  const text = "# Plan: feat\n\n## Current Status\n\nnot started\n\n- Run it (needs testing)\n";
  const { projectRoot, mainCopy } = makeFixture(t, { planText: text });
  const before = readFileSync(mainCopy);

  const blockers = await step2VerifyDone(null, { "autonomous/feat": mainCopy }, projectRoot, "proj", { skipTesting: true });

  deepEqual(readFileSync(mainCopy), before);
  equal(blockers.filter(b => b.includes("plan has (needs testing)")).length, 0);
});

test("step3 commits an in-repo plan when the row path spells the directory in the wrong case", { skip: process.platform !== "win32" }, async (t) => {
  const { projectRoot, mainCopy, wt } = makeFixture(t);
  initWorktreeRepo(t, wt);
  const wrongCase = join(projectRoot, "repos", "x", "plans", "feat.md");
  const before = readFileSync(mainCopy);

  await step3UpdateStatus({ "autonomous/feat": wrongCase }, projectRoot, "proj", { mergeDate: "2026-11-30" });

  deepEqual(readFileSync(mainCopy), before);
  ok(runGit(["show", "HEAD:repos/X/plans/feat.md"], wt).stdout.includes("✓ Merged"));
});

test("branchPlanPath: an external plan keeps the repo-local heuristic", (t) => {
  const { tmp, projectRoot } = makeFixture(t);
  const externalPlan = join(tmp, "claude", "repos", "proj", "plans", "sub", "feat.md");
  mkdirSync(dirname(externalPlan), { recursive: true });
  writeFileSync(externalPlan, PLAN_TEXT);
  const wt = join(tmp, ".worktrees", "proj", "feat");
  const branchCopy = join(wt, "plans", "sub", "feat.md");
  mkdirSync(dirname(branchCopy), { recursive: true });
  writeFileSync(branchCopy, PLAN_TEXT);

  const got = branchPlanPath(projectRoot, "proj", "feat", externalPlan);

  ok(got, "expected the heuristic branch copy, got null");
  equal(realpathSync.native(got), realpathSync.native(branchCopy));
});

test("repoRelativePath: null for a sibling sharing the root prefix, a missing file, and the root itself", (t) => {
  const { tmp, projectRoot } = makeFixture(t);
  const sibling = join(tmp, "checkout-other", "x.md");
  mkdirSync(dirname(sibling), { recursive: true });
  writeFileSync(sibling, "x");

  equal(planFiles.repoRelativePath(projectRoot, sibling), null);
  equal(planFiles.repoRelativePath(projectRoot, join(projectRoot, "missing.md")), null);
  equal(planFiles.repoRelativePath(projectRoot, projectRoot), null);
});

test("step2 reads the nested branch copy of an in-repo plan", async (t) => {
  const { projectRoot, mainCopy, wt } = makeFixture(t);
  const branchCopy = join(wt, "repos", "X", "plans", "feat.md");
  mkdirSync(dirname(branchCopy), { recursive: true });
  writeFileSync(branchCopy, "# Plan: feat\n\n## Current Status\n\n- Run it (needs testing)\n");

  const blockers = await step2VerifyDone(null, { "autonomous/feat": mainCopy }, projectRoot, "proj");

  ok(blockers.some(b => b.includes("plan has (needs testing) items")));
});

// ── Config changes mid-run ────────────────────────────────────────────────────
// merge.mjs loads the config once at start and hands that snapshot to each step.
// A reload inside plan lookup would resolve a different worktree than step 0a.

function writeDiskWorktreeBase(t, template) {
  const configDir = join(homedir(), ".pipeline");
  const configFile = join(configDir, "config.json");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configFile, JSON.stringify({ worktree_base: template }));
  t.after(() => rmSync(configFile, { force: true }));
}

function makeConfigChangeFixture(t) {
  const { tmp, projectRoot, mainCopy } = makeFixture(t);
  const startTemplate = join(tmp, "start-wt", "{project}", "{feature}");
  const laterTemplate = join(tmp, "later-wt", "{project}", "{feature}");
  writeDiskWorktreeBase(t, startTemplate);
  const startConfig = loadPipelineConfig();
  writeDiskWorktreeBase(t, laterTemplate);
  const startWt = join(tmp, "start-wt", "proj", "feat");
  const laterWt = join(tmp, "later-wt", "proj", "feat");
  return { tmp, projectRoot, mainCopy, startConfig, startWt, laterWt };
}

test("step2 uses the worktree base resolved at merge start when the config changes mid-run", async (t) => {
  const { projectRoot, mainCopy, startConfig, startWt, laterWt } = makeConfigChangeFixture(t);
  const startCopy = join(startWt, "repos", "X", "plans", "feat.md");
  const laterCopy = join(laterWt, "repos", "X", "plans", "feat.md");
  mkdirSync(dirname(startCopy), { recursive: true });
  writeFileSync(startCopy, "# Plan: feat\n\n- Run it (needs testing)\n");
  mkdirSync(dirname(laterCopy), { recursive: true });
  writeFileSync(laterCopy, "# Plan: feat\n\n## Current Status\n\ndone\n");

  const blockers = await step2VerifyDone(null, { "autonomous/feat": mainCopy }, projectRoot, "proj", {
    _config: startConfig,
  });

  ok(blockers.some(b => b.includes("plan has (needs testing) items")),
    `expected the start-of-run worktree plan to block; got ${JSON.stringify(blockers)}`);
});

test("step3 uses the worktree base resolved at merge start when the config changes mid-run", async (t) => {
  const { projectRoot, mainCopy, startConfig, startWt, laterWt } = makeConfigChangeFixture(t);
  initWorktreeRepo(t, startWt);
  initWorktreeRepo(t, laterWt);
  const startCopy = join(startWt, "repos", "X", "plans", "feat.md");
  const laterCopy = join(laterWt, "repos", "X", "plans", "feat.md");
  const laterBefore = readFileSync(laterCopy, "utf8");

  await step3UpdateStatus({ "autonomous/feat": mainCopy }, projectRoot, "proj", {
    mergeDate: "2026-11-30", _config: startConfig,
  });

  ok(readFileSync(startCopy, "utf8").includes("✓ Merged 2026-11-30"), "the start-of-run worktree plan is updated");
  equal(readFileSync(laterCopy, "utf8"), laterBefore, "the worktree from the changed config is left untouched");
  equal(runGit(["log", "-1", "--format=%s"], laterWt).stdout.trim(), "fixture");
});

// ── Step 6 — --keep-open ──────────────────────────────────────────────────────

function makePlansFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-plan-move-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const plansDir = join(tmp, "plans");
  mkdirSync(plansDir, { recursive: true });
  const plan = join(plansDir, "feat.md");
  writeFileSync(plan, "# Plan: feat\n");
  return { plansDir, plan };
}

test("step6MovePlans: --keep-open leaves the plan in plans/ and writes no complete/", (t) => {
  const { plansDir, plan } = makePlansFixture(t);

  step6MovePlans({ "autonomous/feat": plan }, { keepOpen: true });

  ok(existsSync(plan));
  ok(!existsSync(join(plansDir, "complete")));
});

// False-positive guard: the default must still archive, or --keep-open would be the only path.
test("step6MovePlans: default still moves the plan to complete/", (t) => {
  const { plansDir, plan } = makePlansFixture(t);

  step6MovePlans({ "autonomous/feat": plan });

  ok(!existsSync(plan));
  ok(existsSync(join(plansDir, "complete", "feat.md")));
});

test("isExternalPath: ~/path is external", () => {
  ok(isExternalPath("~/.pipeline/hooks/on-merge.mjs", "~/.pipeline/hooks/on-merge.mjs"));
});

test("isExternalPath: $HOME/path is external", () => {
  ok(isExternalPath("$HOME/.claude/skills/foo/SKILL.md", "$HOME/.claude/skills/foo/SKILL.md"));
});

test("isExternalPath: ${HOME}/path is external", () => {
  ok(isExternalPath("${HOME}/bar.md", "${HOME}/bar.md"));
});

test("isExternalPath: absolute Windows path outside project is external", () => {
  // normalizePlanPath leaves the C:/ prefix intact when the project name is not
  // in the path segments — signal that it resolved outside the project tree.
  const norm = "C:/code/other-repo/scripts/foo.mjs";
  ok(isExternalPath("C:/code/other-repo/scripts/foo.mjs", norm));
});

test("isExternalPath: absolute Unix path outside project is external", () => {
  ok(isExternalPath("/usr/local/share/foo.mjs", "/usr/local/share/foo.mjs"));
});

test("isExternalPath: in-project absolute path (normalized to relative) is not external", () => {
  // normalizePlanPath strips the drive prefix when the project name is in the segments,
  // so the normalized form is relative — not external.
  equal(isExternalPath("C:/code/my-project/src/foo.ts", "src/foo.ts"), false);
});

test("isExternalPath: bare relative path is not external", () => {
  equal(isExternalPath("plugins/pipeline/REFERENCE.md", "plugins/pipeline/REFERENCE.md"), false);
});
