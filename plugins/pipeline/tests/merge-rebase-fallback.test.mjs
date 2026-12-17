import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

function seedRepo(t, extraFiles = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-fallback-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  runGit(["init", "-q", "-b", "master"], projectDir);
  runGit(["config", "user.email", "test@example.com"], projectDir);
  runGit(["config", "user.name", "Test"], projectDir);
  writeFileSync(join(projectDir, "README.md"), "fixture\n");
  for (const [name, content] of Object.entries(extraFiles)) {
    writeFileSync(join(projectDir, name), content);
  }
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "seed"], projectDir);
  return { tmp, projectDir };
}

function makeRepo(t) {
  const { tmp, projectDir } = seedRepo(t, { "shared.txt": "base\n" });
  const wt = join(tmp, "wt");
  runGit(["worktree", "add", "-q", "-b", "autonomous/feat-x", wt, "master"], projectDir);
  return { projectDir, wt };
}

// The branch checked out in the main worktree: a paused rebase's detached HEAD
// hides it from `worktree list`, so step 0a resolves the fallback to the project
// root and its checkout succeeds — the case that reaches the abort.
function makeRepoOnBranch(t) {
  const { projectDir } = seedRepo(t);
  runGit(["checkout", "-q", "-b", "autonomous/feat-x"], projectDir);
  return { projectDir };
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

// Pause an interactive rebase on its first commit by rewriting pick → edit, and
// assert the fixture really holds a paused, detached rebase. Returns its state
// directory and the HEAD the pause left behind.
function pauseInteractiveRebase(dir) {
  const editor = join(dirname(dir), "sequence-editor.mjs");
  writeFileSync(editor,
    'import { readFileSync, writeFileSync } from "node:fs";\n' +
    'const todo = process.argv[2];\n' +
    'writeFileSync(todo, readFileSync(todo, "utf8").replace(/^pick /m, "edit "));\n');
  const started = spawnSync("git", ["rebase", "-i", "master"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_SEQUENCE_EDITOR: `"${process.execPath}" "${editor}"` },
  });
  equal(started.status, 0,
    `fixture: the interactive rebase must pause at the edit:\n${started.stdout}\n${started.stderr}`);
  const stateDir = resolve(dir, runGit(["rev-parse", "--git-path", "rebase-merge"], dir).stdout.trim());
  ok(existsSync(stateDir), "fixture: a paused rebase must leave rebase-merge behind");
  const pausedHead = runGit(["rev-parse", "HEAD"], dir).stdout.trim();
  equal(runGit(["symbolic-ref", "-q", "HEAD"], dir, { check: false }).code, 1,
    "fixture: a paused rebase leaves HEAD detached");
  return { stateDir, pausedHead };
}

test("step0a passes with a note when rebase conflicts but merge-tree is clean", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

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

  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), branch);
  ok(!rebaseInProgress(wt), "rebase state must be aborted");
  equal(runGit(["status", "--porcelain"], wt).stdout.trim(), "");
  equal(runGit(["show", "HEAD:feature.txt"], wt).stdout, "feature\n");
});

test("step0a fails when rebase refuses to start, even if merge-tree is clean", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

  commitFile(wt, "feature.txt", "feature\n", "feature file");
  commitFile(projectDir, "other.txt", "other\n", "advance master");

  // The commit-only probe is clean: the branch's net diff from master does not
  // overlap master's new file. Only a genuine replay conflict may take the
  // fallback, so this clean probe must not rescue a rebase that never started.
  const probe = runGit(["merge-tree", "--write-tree", "master", branch], projectDir, { check: false });
  equal(probe.code, 0, `fixture: merge-tree probe must be clean:\n${probe.stdout}\n${probe.stderr}`);

  // An unstaged edit makes `git rebase` refuse to start.
  writeFileSync(join(wt, "README.md"), "dirty\n");

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, false, `a refused rebase must fail step 0a; stderr:\n${stderr}`);
  ok(stderr.includes("BLOCKER"), `expected a BLOCKER:\n${stderr}`);
  ok(!/3-way/i.test(stderr), `must not take the merge-tree fallback:\n${stderr}`);
  ok(/unstaged changes/i.test(stderr), `original git error must be surfaced:\n${stderr}`);

  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), branch);
  ok(!rebaseInProgress(wt), "no rebase state may be left behind");
  equal(runGit(["show", "HEAD:feature.txt"], wt).stdout, "feature\n");
  equal(readFileSync(join(wt, "README.md"), "utf8"), "dirty\n");
});

// A rebase paused at an interactive `edit` leaves a clean tree, so the checkout
// below it succeeds and its state survives into the next `git rebase`, which then
// refuses to start with exit 128. Step 0a must not read that refusal as its own
// replay conflict and abort an operation it never began.
test("step0a leaves a paused interactive rebase untouched", async (t) => {
  const { projectDir } = makeRepoOnBranch(t);
  const branch = "autonomous/feat-x";

  commitFile(projectDir, "feature.txt", "one\n", "feature one");
  commitFile(projectDir, "feature.txt", "two\n", "feature two");
  const tipBefore = runGit(["rev-parse", branch], projectDir).stdout.trim();

  const { stateDir, pausedHead } = pauseInteractiveRebase(projectDir);

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, false, `a pre-existing rebase must fail step 0a; stderr:\n${stderr}`);
  ok(stderr.includes("BLOCKER"), `expected a BLOCKER:\n${stderr}`);
  ok(/already in progress/i.test(stderr), `expected the existing rebase named:\n${stderr}`);
  ok(/rebase --continue/.test(stderr), `expected instructions to resume it:\n${stderr}`);
  ok(/rebase --abort/.test(stderr), `expected instructions to abort it:\n${stderr}`);
  ok(!/3-way/i.test(stderr), `must not take the merge-tree fallback:\n${stderr}`);

  // The operation step 0a did not start must still be there, untouched, and resumable.
  ok(existsSync(stateDir), "the pre-existing rebase state must survive");
  equal(runGit(["rev-parse", "HEAD"], projectDir).stdout.trim(), pausedHead,
    "the paused rebase's HEAD must not move");
  equal(runGit(["rev-parse", branch], projectDir).stdout.trim(), tipBefore,
    "the branch tip must not move");

  const recovered = runGit(["rebase", "--abort"], projectDir, { check: false });
  equal(recovered.code, 0, `the operator must still be able to abort it:\n${recovered.stderr}`);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim(), branch);
  equal(runGit(["rev-parse", branch], projectDir).stdout.trim(), tipBefore);
});

// The branch lives in a linked worktree outside the template path, and a paused
// rebase detaches its HEAD, so `git worktree list` shows `detached` instead of a
// branch record. Step 0a must still find that worktree — by reading the paused
// rebase's head-name — or it inspects the project root, finds no state there, and
// starts a second rebase.
test("step0a detects a paused rebase in a linked worktree outside the template path", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

  commitFile(wt, "feature.txt", "one\n", "feature one");
  commitFile(wt, "feature.txt", "two\n", "feature two");
  const tipBefore = runGit(["rev-parse", branch], projectDir).stdout.trim();

  const { stateDir, pausedHead } = pauseInteractiveRebase(wt);

  // The defect's precondition: the paused worktree is not where the template points.
  const templateWt = join(dirname(projectDir), ".worktrees", "proj", "feat-x");
  ok(!existsSync(templateWt),
    `fixture: the paused worktree must sit outside the template path (${templateWt})`);

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, false, `a pre-existing rebase must fail step 0a; stderr:\n${stderr}`);
  ok(stderr.includes("BLOCKER"), `expected a BLOCKER:\n${stderr}`);
  ok(/already in progress/i.test(stderr), `expected the existing rebase named:\n${stderr}`);
  ok(/rebase --continue/.test(stderr), `expected instructions to resume it:\n${stderr}`);
  ok(/rebase --abort/.test(stderr), `expected instructions to abort it:\n${stderr}`);
  ok(!/3-way/i.test(stderr), `must not take the merge-tree fallback:\n${stderr}`);

  // The operation step 0a did not start must still be there, untouched, and resumable.
  ok(existsSync(stateDir), "the pre-existing rebase state must survive");
  equal(runGit(["rev-parse", "HEAD"], wt).stdout.trim(), pausedHead,
    "the paused rebase's HEAD must not move");
  equal(runGit(["rev-parse", branch], projectDir).stdout.trim(), tipBefore,
    "the branch tip must not move");
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim(), "master",
    "the project root must stay on master");

  const recovered = runGit(["rebase", "--abort"], wt, { check: false });
  equal(recovered.code, 0, `the operator must still be able to abort it:\n${recovered.stderr}`);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), branch);
  equal(runGit(["rev-parse", branch], projectDir).stdout.trim(), tipBefore);
});

// `head-name` is the only record of which branch a paused rebase holds. If it
// cannot be read, the detached record hides the branch from `worktree list`, so
// step 0a falls back to the project root. The checkout there succeeds — the
// branch is free while its real worktree is detached — and rebases the branch
// out from under the paused operation. Refuse instead of guessing.
test("step0a fails closed when a paused rebase's branch identity is unreadable", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

  commitFile(wt, "feature.txt", "one\n", "feature one");
  commitFile(wt, "feature.txt", "two\n", "feature two");
  const tipBefore = runGit(["rev-parse", branch], projectDir).stdout.trim();

  // Pause an interactive rebase in the linked worktree, then remove the record
  // that names the branch.
  const { stateDir } = pauseInteractiveRebase(wt);
  ok(existsSync(join(stateDir, "head-name")), "fixture: the paused rebase must record its branch");
  rmSync(join(stateDir, "head-name"));

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, false, `an unplaceable branch beside a paused rebase must fail step 0a; stderr:\n${stderr}`);
  ok(stderr.includes("BLOCKER"), `expected a BLOCKER:\n${stderr}`);
  const plain = stderr.replace(/\\/g, "/");
  ok(plain.includes(wt.replace(/\\/g, "/")), `expected the affected worktree named:\n${stderr}`);
  ok(plain.includes(stateDir.replace(/\\/g, "/")), `expected the paused rebase's state path named:\n${stderr}`);
  ok(/head-name/.test(stderr), `expected the unreadable record named:\n${stderr}`);
  ok(!/3-way/i.test(stderr), `must not take the merge-tree fallback:\n${stderr}`);

  // Nothing moved: the paused operation survives, the branch tip is untouched,
  // and the branch was not checked out in the project root.
  ok(existsSync(stateDir), "the paused rebase state must survive");
  equal(runGit(["rev-parse", branch], projectDir).stdout.trim(), tipBefore);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim(), "master",
    "the project root must stay on master");
});

// A paused rebase frees its branch for checkout, so the branch can be attached
// at the project root while the paused worktree stays detached. That attached
// record makes the branch look placeable and hides the paused operation: step 0a
// checked it out at the root and rebased it past the paused worktree's
// `orig-head`, so aborting the pause would reset the branch to the old tip.
test("step0a fails closed when an unowned paused rebase's branch is attached elsewhere", async (t) => {
  const { projectDir, wt } = makeRepo(t);
  const branch = "autonomous/feat-x";

  commitFile(wt, "feature.txt", "one\n", "feature one");
  commitFile(wt, "feature.txt", "two\n", "feature two");
  const tipBefore = runGit(["rev-parse", branch], projectDir).stdout.trim();

  const { stateDir } = pauseInteractiveRebase(wt);
  rmSync(join(stateDir, "head-name"));
  equal(readFileSync(join(stateDir, "orig-head"), "utf8").trim(), tipBefore,
    "fixture: the pause originated at the branch tip");

  // Advance master while the project root still holds it, so a rebase would move
  // the branch; attach the branch at the project root while the paused worktree stays detached.
  commitFile(projectDir, "other.txt", "other\n", "advance master");
  const co = runGit(["checkout", branch], projectDir, { check: false });
  equal(co.code, 0, `fixture: the detached worktree frees the branch for checkout:\n${co.stderr}`);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim(), branch);

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, false, `an attached checkout must not bypass the guard; stderr:\n${stderr}`);
  ok(stderr.includes("BLOCKER"), `expected a BLOCKER:\n${stderr}`);
  const plain = stderr.replace(/\\/g, "/");
  ok(plain.includes(wt.replace(/\\/g, "/")), `expected the paused worktree named:\n${stderr}`);
  ok(/head-name/.test(stderr), `expected the unreadable record named:\n${stderr}`);
  ok(/rebase --quit/.test(stderr), `expected rebase --quit recovery step:\n${stderr}`);
  ok(/reset --hard/.test(stderr), `expected reset --hard to clear unmerged index:\n${stderr}`);
  ok(!/--(?:continue|skip|abort)/.test(stderr), `must not suggest commands that fail without head-name:\n${stderr}`);
  ok(!/check\s*out/i.test(stderr), `must not advise checkout after --quit:\n${stderr}`);
  ok(!/refs\/heads/.test(stderr), `must not suggest a branch name for head-name:\n${stderr}`);
  ok(!/3-way/i.test(stderr), `must not take the merge-tree fallback:\n${stderr}`);

  // Nothing moved: the pause survives at its own origin, and neither the branch
  // nor the attached checkout was rebased.
  ok(existsSync(stateDir), "the paused rebase state must survive");
  equal(readFileSync(join(stateDir, "orig-head"), "utf8").trim(), tipBefore,
    "the paused rebase's orig-head must not change");
  equal(runGit(["rev-parse", branch], projectDir).stdout.trim(), tipBefore,
    "the branch tip must not move");
  equal(runGit(["rev-parse", "HEAD"], projectDir).stdout.trim(), tipBefore,
    "the attached checkout must not advance");

  // Executing the advised recovery commands clears the unowned state cleanly.
  const quit = runGit(["rebase", "--quit"], wt, { check: false });
  equal(quit.code, 0, `advised rebase --quit must succeed:\n${quit.stderr}`);
  const reset = runGit(["reset", "--hard"], wt, { check: false });
  equal(reset.code, 0, `advised reset --hard must succeed:\n${reset.stderr}`);
  ok(!existsSync(stateDir), "rebase --quit must clear the paused rebase state");
});

test("advised recovery clears a conflict-paused unowned rebase so step0a succeeds on re-run", async (t) => {
  const { tmp, projectDir } = seedRepo(t, { "shared.txt": "base\n" });
  const branch = "autonomous/feat-x";
  const wt = join(tmp, ".worktrees", "proj", "feat-x");
  mkdirSync(join(tmp, ".worktrees", "proj"), { recursive: true });
  runGit(["worktree", "add", "-q", "-b", branch, wt, "master"], projectDir);
  commitFile(wt, "shared.txt", "branch edit\n", "branch edit");
  commitFile(projectDir, "shared.txt", "master edit\n", "master edit");
  const paused = runGit(["rebase", "master"], wt, { check: false });
  ok(paused.code !== 0, "fixture: rebase must pause on conflict");
  const stateDir = resolve(wt, runGit(["rev-parse", "--git-path", "rebase-merge"], wt).stdout.trim());
  rmSync(join(stateDir, "head-name"));
  ok(runGit(["status", "--porcelain"], wt).stdout.includes("UU"), "fixture: index holds unmerged conflict");

  const blocked = await captureStderr(() => step0aRebase(projectDir, "proj", [branch], "master"));
  equal(blocked.value, false, `unowned conflict pause must block:\n${blocked.stderr}`);

  equal(runGit(["rebase", "--quit"], wt, { check: false }).code, 0, "advised rebase --quit succeeds");
  equal(runGit(["reset", "--hard"], wt, { check: false }).code, 0, "advised reset --hard clears conflict");
  equal(runGit(["status", "--porcelain"], wt).stdout.trim(), "", "worktree index is clean after reset --hard");

  // Re-running step0a for a clean branch on the same repo now succeeds without hitting unmerged-index refusal.
  runGit(["branch", "autonomous/clean-y", "master"], projectDir);
  const rerun = await captureStderr(() => step0aRebase(projectDir, "proj", ["autonomous/clean-y"], "master"));
  equal(rerun.value, true, `step0a must succeed after advised recovery:\n${rerun.stderr}`);
});

// `git am` shares the `rebase-apply` admin directory with `git rebase --apply`
// but marks `applying`, and on a detached HEAD it writes no `head-name`. It owns
// no branch, so it must not be read as a rebase whose branch identity is lost —
// that would block an unrelated merge with a recovery step it never wrote.
test("step0a ignores a paused git am in a detached linked worktree", async (t) => {
  const { tmp, projectDir } = seedRepo(t);
  const branch = "autonomous/feat-x";
  runGit(["branch", branch], projectDir);

  // A detached linked worktree whose file makes the patch below fail to apply.
  const amWt = join(tmp, "am-wt");
  runGit(["worktree", "add", "-q", "-b", "am-base", amWt, "master"], projectDir);
  runGit(["checkout", "-q", "--detach"], amWt);
  commitFile(amWt, "README.md", "am base\n", "am base");
  runGit(["checkout", "-q", "-b", "side", "master"], projectDir);
  commitFile(projectDir, "README.md", "side\n", "side edit");
  const patchDir = join(tmp, "patches");
  mkdirSync(patchDir);
  runGit(["format-patch", "-q", "-1", "-o", patchDir, "master"], projectDir);
  runGit(["checkout", "-q", "master"], projectDir);
  const am = runGit(["am", join(patchDir, readdirSync(patchDir)[0])], amWt, { check: false });
  ok(am.code !== 0, `fixture: the am must fail to apply:\n${am.stdout}\n${am.stderr}`);
  const amState = resolve(amWt, runGit(["rev-parse", "--git-path", "rebase-apply"], amWt).stdout.trim());
  ok(existsSync(join(amState, "applying")), "fixture: git am marks rebase-apply/applying");
  ok(!existsSync(join(amState, "head-name")), "fixture: a detached am writes no head-name");

  const { value, stderr } = await captureStderr(() =>
    step0aRebase(projectDir, "proj", [branch], "master"));

  equal(value, true, `a paused git am must not block an unrelated merge; stderr:\n${stderr}`);
  ok(!stderr.includes("BLOCKER"), `expected no BLOCKER:\n${stderr}`);
  ok(!/head-name/.test(stderr), `must not report an am as an unowned rebase:\n${stderr}`);
  ok(existsSync(join(amState, "applying")), "the paused am must survive");

  const recovered = runGit(["am", "--abort"], amWt, { check: false });
  equal(recovered.code, 0, `the operator must still be able to abort the am:\n${recovered.stderr}`);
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

  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), branch);
  ok(!rebaseInProgress(wt), "rebase state must be aborted");
  equal(runGit(["status", "--porcelain"], wt).stdout.trim(), "");
  equal(runGit(["show", "HEAD:shared.txt"], wt).stdout, "feature\n");
});
