// Step 7 (commit project). On Windows a wrong-case `git add` exits 0 and stages
// nothing, so step 7 must stage the plans dir by its on-disk-case path.
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { parseArgs, step5SquashMerge } from "./merge.mjs";
import {
  dirtyTreeVerdict, mergeWriteSet, partitionDirtyPaths, resetProjectHead, step7CommitProject,
} from "./project-commit.mjs";
import { orphanArchiveMoves, step3UpdateStatus, step6bArchiveOrphanedPlans } from "./plan-files.mjs";
import { close, connectPath, rowAdd, rowGet, rowUpdate } from "../../../src/db/index.mjs";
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

// Step 5 checks the target branch out of the project dir. A local edit is overwritten
// only when the file differs between the current HEAD and the target, so that direct
// diff belongs in the write set too — the branch-vs-target diff alone can miss it.
test("mergeWriteSet: includes files the later target checkout would overwrite", (t) => {
  const { projectDir } = makeProjectRepo(t);
  const base = runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim();
  const shared = join(projectDir, "shared.txt");
  writeFileSync(shared, "base\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "shared"], projectDir);

  // The branch to merge does not touch shared.txt.
  runGit(["checkout", "-q", "-b", "feature"], projectDir);
  writeFileSync(join(projectDir, "touched.txt"), "x\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "feature"], projectDir);

  // The checkout sits on another branch whose shared.txt differs from the target.
  runGit(["checkout", "-q", base], projectDir);
  runGit(["checkout", "-q", "-b", "current"], projectDir);
  writeFileSync(shared, "current\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "current"], projectDir);
  writeFileSync(shared, "local edit\n");

  const set = mergeWriteSet(projectDir, ["feature"], base, {});

  ok(set.has("shared.txt"), "an edit the target checkout would refuse to overwrite must block");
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

// ── Step 6b archives — they are this merge's writes too ──────────────────────
// Step 6b renames other done plans into complete/, but step 7 used to receive only the
// current merge's plans and scoped its commit to those paths, leaving the archives
// uncommitted. The moves it performs must reach both the pre-check and the pathspec.

// A repo whose plans dir also holds a plan owned by an already-done row.
function makeOrphanFixture(t) {
  const { projectDir, plan } = makeProjectRepo(t);
  const plansDir = join(projectDir, "repos", "X", "plans");
  const orphan = join(plansDir, "orphan.md");
  const orphanTest = join(plansDir, "orphan-test-plan.md");
  writeFileSync(orphan, "# Plan: orphan\n");
  writeFileSync(orphanTest, "# Test plan: orphan\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "orphan plans"], projectDir);
  const db = connectPath(":memory:");
  t.after(() => close(db));
  rowAdd(db, "X", { feature: "orphan", planFile: orphan, stage: "done" });
  return { db, projectDir, plan, plansDir, orphan };
}

test("step7 commits the orphan plans step 6b archived outside this merge", async (t) => {
  const { db, projectDir, plan, plansDir } = makeOrphanFixture(t);
  const moves = step6bArchiveOrphanedPlans(db, "X", { plansDir });
  movePlanToComplete(projectDir, plan);

  const committed = await step7CommitProject(projectDir, ["autonomous/feat"], {
    plansDir,
    planFiles: { "autonomous/feat": plan },
    archiveMoves: moves,
  });

  equal(committed, true);
  equal(runGit(["status", "--porcelain"], projectDir).stdout.trim(), "", "no archive left uncommitted");
  const names = runGit(["show", "--name-only", "--format=", "--no-renames", "HEAD"], projectDir).stdout;
  ok(names.includes("repos/X/plans/complete/orphan.md"), "the archived plan lands in the commit");
  ok(names.includes("repos/X/plans/complete/orphan-test-plan.md"), "its test plan lands too");
});

// Step 5 marks the merged branch's row done, so under --keep-open step 6b would see the
// still-active plan as an orphan. The plan must stay in plans/ with its status intact.
function makeKeepOpenFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-keep-open-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  const plansDir = join(tmp, "plans");
  mkdirSync(plansDir, { recursive: true });
  const plan = join(plansDir, "orphan.md");
  writeFileSync(plan, "# Plan: orphan\n\n## Current Status\n\nin progress\n");
  const db = connectPath(":memory:");
  t.after(() => close(db));
  rowAdd(db, "X", { feature: "orphan", planFile: plan, stage: "done" });
  return { db, projectDir, plansDir, plan };
}

test("a --keep-open merge leaves the active plan in plans/ with its Current Status unchanged", async (t) => {
  const { db, projectDir, plansDir, plan } = makeKeepOpenFixture(t);
  const before = readFileSync(plan, "utf8");

  await step3UpdateStatus({ "autonomous/orphan": plan }, projectDir, "X", {
    keepOpen: true, mergeDate: "2026-11-30",
  });
  step6bArchiveOrphanedPlans(db, "X", { plansDir, excludeSlugs: ["orphan"] });

  const stayedInPlans = existsSync(plan);
  deepEqual(
    {
      inPlans: stayedInPlans,
      currentStatus: stayedInPlans ? readFileSync(plan, "utf8") : null,
      archived: existsSync(join(plansDir, "complete", "orphan.md")),
    },
    { inPlans: true, currentStatus: before, archived: false },
  );
});

// The keep-open exclusion lives only in the invocation that passed --keep-open. Step 5
// marks the row done, so the NEXT ordinary merge of another branch sees it as an orphan.
// The decision has to persist on the row itself, not just in this run's arguments.
function makeTwoMergeFixture(t) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-keep-open-later-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  runGit(["init", "-q"], projectDir);
  runGit(["config", "user.email", "test@example.com"], projectDir);
  runGit(["config", "user.name", "Test"], projectDir);
  writeFileSync(join(projectDir, "base.txt"), "base\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "fixture"], projectDir);
  const target = runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim();

  for (const slug of ["a", "b"]) {
    runGit(["checkout", "-q", "-b", `autonomous/${slug}`, target], projectDir);
    writeFileSync(join(projectDir, `${slug}.txt`), `${slug}\n`);
    runGit(["add", "-A"], projectDir);
    runGit(["commit", "-q", "-m", slug], projectDir);
    runGit(["checkout", "-q", target], projectDir);
  }

  const plansDir = join(tmp, "plans");
  mkdirSync(plansDir, { recursive: true });
  const planA = join(plansDir, "a.md");
  const planB = join(plansDir, "b.md");
  writeFileSync(planA, "# Plan: a\n\n## Current Status\n\nin progress\n");
  writeFileSync(planB, "# Plan: b\n\n## Current Status\n\nin progress\n");

  const db = connectPath(":memory:");
  t.after(() => close(db));
  rowAdd(db, "X", { feature: "a", planFile: planA, stage: "merge" });
  rowAdd(db, "X", { feature: "b", planFile: planB, stage: "merge" });
  return { db, projectDir, target, plansDir, planA, planB };
}

// gh is absent in the fixture: a non-zero status means no open PR.
const noPR = () => ({ status: 1, stdout: "", stderr: "" });

test("step5 aborts a keep-open merge when the marker write fails", async (t) => {
  const { db, projectDir, target, planA } = makeTwoMergeFixture(t);
  const branch = "autonomous/a";
  const before = runGit(["rev-parse", target], projectDir).stdout.trim();
  db.exec(`
    CREATE TRIGGER reject_notes_update BEFORE UPDATE OF notes_extra ON pipeline_rows
    BEGIN
      SELECT RAISE(ABORT, 'marker write failed');
    END
  `);

  await rejects(
    step5SquashMerge(db, "X", projectDir, [branch], { [branch]: planA }, target,
      { spawn: noPR, keepOpen: true }),
    /marker write failed/,
  );
  equal(runGit(["rev-parse", target], projectDir).stdout.trim(), before);
  equal(runGit(["show-ref", "--verify", "--quiet", "refs/heads/" + branch], projectDir).code, 0);
});

test("step5 appends the keep-open marker once and preserves an intervening note", async (t) => {
  const { db, projectDir, target, planA } = makeTwoMergeFixture(t);
  const branch = "autonomous/a";
  rowUpdate(db, "X", "a", { notes_extra: "operator note" });
  let appendPending = true;
  const interleavedDb = {
    exec: sql => db.exec(sql),
    prepare(sql) {
      if (appendPending && /UPDATE pipeline_rows SET\s+notes_extra/i.test(sql)) {
        appendPending = false;
        db.prepare("UPDATE pipeline_rows SET notes_extra = notes_extra || ? WHERE project = ? AND feature = ?")
          .run(" another note", "X", "a");
      }
      return db.prepare(sql);
    },
  };

  await step5SquashMerge(interleavedDb, "X", projectDir, [branch], { [branch]: planA }, target,
    { spawn: noPR, keepOpen: true });
  runGit(["branch", branch, target], projectDir);
  await step5SquashMerge(db, "X", projectDir, [branch], { [branch]: planA }, target,
    { spawn: noPR, keepOpen: true });

  equal(appendPending, false, "the intervening note was appended");
  equal(rowGet(db, "X", "a").notes_extra, "operator note another note [keep-open]");
});

// Interactive branches are merged with --keep-open but were never queued, so they
// have no pipeline row. With no row the orphan sweep has nothing to exclude, so the
// missing marker must not refuse the merge.
test("--keep-open squash-merges a branch that has no pipeline row", async (t) => {
  const { db, projectDir, target, plansDir, planA } = makeTwoMergeFixture(t);
  const branch = "autonomous/interactive-feature";
  runGit(["checkout", "-q", "-b", branch, target], projectDir);
  writeFileSync(join(projectDir, "interactive.txt"), "interactive\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "interactive"], projectDir);
  runGit(["checkout", "-q", target], projectDir);
  const before = runGit(["rev-parse", target], projectDir).stdout.trim();

  await step5SquashMerge(db, "X", projectDir, [branch], {}, target,
    { spawn: noPR, keepOpen: true });

  ok(runGit(["rev-parse", target], projectDir).stdout.trim() !== before, "the target branch gains the squash commit");
  equal(runGit(["show", `${target}:interactive.txt`], projectDir).stdout, "interactive\n");
  ok(existsSync(planA), "the plan stays in plans/");
  equal(existsSync(join(plansDir, "complete", "a.md")), false, "nothing is archived");
});

test("a --keep-open merge's plan survives a later ordinary merge of another branch", async (t) => {
  const { db, projectDir, target, plansDir, planA, planB } = makeTwoMergeFixture(t);
  const before = readFileSync(planA, "utf8");

  await step5SquashMerge(db, "X", projectDir, ["autonomous/a"], { "autonomous/a": planA }, target,
    { spawn: noPR, keepOpen: true });
  await step5SquashMerge(db, "X", projectDir, ["autonomous/b"], { "autonomous/b": planB }, target,
    { spawn: noPR });
  step6bArchiveOrphanedPlans(db, "X", { plansDir });

  const stayedInPlans = existsSync(planA);
  deepEqual(
    {
      inPlans: stayedInPlans,
      text: stayedInPlans ? readFileSync(planA, "utf8") : null,
      archived: existsSync(join(plansDir, "complete", "a.md")),
    },
    { inPlans: true, text: before, archived: false },
  );
  equal(existsSync(planB), false, "the ordinary merge's plan leaves plans/");
  ok(existsSync(join(plansDir, "complete", "b.md")), "the ordinary merge's plan is archived");
});

// An archived test plan is authoritative: a later orphan sweep must never replace it.
test("step 6b never overwrites an existing completed test plan", (t) => {
  const { db, projectDir, plansDir } = makeOrphanFixture(t);
  const completeTest = join(plansDir, "complete", "orphan-test-plan.md");
  mkdirSync(dirname(completeTest), { recursive: true });
  const archived = "# Test plan: orphan (completed earlier)\n";
  writeFileSync(completeTest, archived);
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "completed test plan"], projectDir);

  step6bArchiveOrphanedPlans(db, "X", { plansDir });

  equal(readFileSync(completeTest, "utf8"), archived, "the archived test plan is not overwritten");
  ok(existsSync(join(plansDir, "orphan-test-plan.md")), "the test plan whose destination exists stays put");
  ok(existsSync(join(plansDir, "complete", "orphan.md")), "the plan itself still archives");
});

test("the dirty pre-check blocks a local edit to a plan step 6b would archive", (t) => {
  const { db, projectDir, plansDir, orphan } = makeOrphanFixture(t);
  writeFileSync(orphan, "# Plan: orphan\n\nedited by another session\n");

  const moves = orphanArchiveMoves(db, "X", { plansDir });
  const writeSet = mergeWriteSet(projectDir, [], "HEAD", {}, moves.map(m => m.src));
  const { blocking } = dirtyTreeVerdict(projectDir, writeSet);

  ok(blocking.includes("repos/X/plans/orphan.md"),
    "an edit the archive would carry into the commit must block, not be renamed along");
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
