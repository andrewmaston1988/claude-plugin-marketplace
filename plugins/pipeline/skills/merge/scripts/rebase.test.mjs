// Step 0a must rebase a branch in whatever worktree has it checked out. The
// feature-worktree template is plan-stem derived, so it cannot find an
// `interactive/*` branch: falling back to the project root then fails
// "already used by worktree" (exit 3).
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects, throws } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { step0aRebase, worktreeFor, runGit, precheckLockForRebase, GitError } from "./rebase.mjs";

const slashes = (p) => p.replace(/\\/g, "/");

// A repo on `master` plus `interactive/x` one commit ahead, checked out in a
// linked worktree outside the template-derived `.worktrees/<project>/<feature>`
// location so the featureWorktreePath lookup cannot find it.
function makeRepoWithInteractiveWorktree(t, dir = "x") {
  const tmp = mkdtempSync(join(tmpdir(), "merge-step0a-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  runGit(["init", "-q", "-b", "master"], projectDir);
  runGit(["config", "user.email", "test@example.com"], projectDir);
  runGit(["config", "user.name", "Test"], projectDir);
  writeFileSync(join(projectDir, "README.md"), "fixture\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "fixture"], projectDir);

  const wt = join(tmp, "linked", dir);
  runGit(["worktree", "add", "-q", "-b", "interactive/x", wt, "master"], projectDir);
  writeFileSync(join(wt, "branch.txt"), "interactive\n");
  runGit(["add", "-A"], wt);
  runGit(["commit", "-q", "-m", "interactive commit"], wt);
  return { tmp, projectDir, wt };
}

test("worktreeFor returns the worktree checking out the branch, else null", (t) => {
  const { projectDir, wt } = makeRepoWithInteractiveWorktree(t);

  equal(slashes(worktreeFor(projectDir, "interactive/x")), slashes(wt));
  equal(worktreeFor(projectDir, "interactive/missing"), null);
});

// A failed listing is not an absent worktree: falling back to the template path
// hides git's own error and can fail the checkout in the project root instead.
test("worktreeFor throws git's failure instead of reporting no worktree", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "merge-not-a-repo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  throws(
    () => worktreeFor(dir, "interactive/x"),
    (e) => e instanceof GitError && /not a git repository/i.test(e.message) && e.message.includes(dir),
  );
});

test("worktreeFor reads a path git would quote, unquoted", (t) => {
  // A non-ASCII name is C-quoted by plain --porcelain; -z leaves it as written.
  const { projectDir, wt } = makeRepoWithInteractiveWorktree(t, "naïve x");

  equal(slashes(worktreeFor(projectDir, "interactive/x")), slashes(wt));
});

// A paused rebase detaches HEAD, so only a porcelain `detached` record can hold
// one. A branch lookup miss must not probe every registered worktree — including
// worktrees attached to unrelated branches, which the listing already settled.
test("worktreeFor probes only detached worktrees for paused rebase state", (t) => {
  const { tmp, projectDir } = makeRepoWithInteractiveWorktree(t);
  runGit(["worktree", "add", "-q", "-b", "other", join(tmp, "linked", "other"), "master"], projectDir);
  const detached = join(tmp, "linked", "detached");
  runGit(["worktree", "add", "-q", "--detach", detached, "master"], projectDir);

  const probed = [];
  const found = worktreeFor(projectDir, "interactive/missing", (path) => {
    probed.push(slashes(path));
    return slashes(path) === slashes(detached)
      ? { path, headName: "refs/heads/interactive/missing" }
      : null;
  });

  equal(slashes(found), slashes(detached), "the detached record's paused branch must be found");
  deepEqual(probed, [slashes(detached)], "an attached worktree holds no paused rebase to probe");
});

// A linked worktree's `.git` is a FILE, so `<worktree>/.git/index.lock` can
// never exist. Git keeps the real lock in the main repo's admin directory; a
// precheck that guesses the path skips a live lock and lets the rebase abort.
test("precheckLockForRebase waits on the index.lock git resolves for a linked worktree", async (t) => {
  const { wt } = makeRepoWithInteractiveWorktree(t);
  const resolved = resolve(wt, runGit(["rev-parse", "--git-path", "index.lock"], wt).stdout.trim());
  const guessed = join(wt, ".git", "index.lock");
  ok(!existsSync(guessed), "a linked worktree's .git is a file, so the guessed path cannot exist");
  ok(slashes(resolved) !== slashes(guessed), `git resolved the lock to ${resolved}, not ${guessed}`);

  // Held past a short deadline: the precheck must see the real lock and throw.
  writeFileSync(resolved, "");
  try {
    await rejects(
      precheckLockForRebase(wt, 300),
      (e) => e instanceof GitError && e.message.includes(resolved),
    );
  } finally {
    rmSync(resolved, { force: true });
  }

  // Released within the deadline: the precheck resolves instead of aborting.
  writeFileSync(resolved, "");
  const release = setTimeout(() => rmSync(resolved, { force: true }), 100);
  try {
    await precheckLockForRebase(wt, 2000);
  } finally {
    clearTimeout(release);
    rmSync(resolved, { force: true });
  }
});

test("step0a rebases an interactive branch in the linked worktree that has it", async (t) => {
  const { projectDir, wt } = makeRepoWithInteractiveWorktree(t);

  const ok = await step0aRebase(projectDir, "proj", ["interactive/x"], "master");

  equal(ok, true);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), "interactive/x");
});

function makeRepoWithWipBranch(t) {
  const tmp = mkdtempSync(join(tmpdir(), "merge-step0a-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const projectDir = join(tmp, "project");
  mkdirSync(projectDir, { recursive: true });
  runGit(["init", "-q", "-b", "master"], projectDir);
  runGit(["config", "user.email", "test@example.com"], projectDir);
  runGit(["config", "user.name", "Test"], projectDir);
  writeFileSync(join(projectDir, "README.md"), "fixture\n");
  runGit(["add", "-A"], projectDir);
  runGit(["commit", "-q", "-m", "fixture"], projectDir);

  const seed = join(tmp, "seed");
  runGit(["worktree", "add", "-q", "-b", "wip/tooltips", seed, "master"], projectDir);
  writeFileSync(join(seed, "wip.txt"), "wip\n");
  runGit(["add", "-A"], seed);
  runGit(["commit", "-q", "-m", "wip commit"], seed);
  runGit(["worktree", "remove", "--force", seed], projectDir);

  const featureWt = join(tmp, ".worktrees", "proj", "tooltips");
  mkdirSync(dirname(featureWt), { recursive: true });
  runGit(["worktree", "add", "-q", "--detach", featureWt, "master"], projectDir);
  return { projectDir, featureWt };
}

test("step0a fallback uses the configured session slug for the feature worktree", async (t) => {
  const { projectDir, featureWt } = makeRepoWithWipBranch(t);
  const config = { session_branch_types: ["autonomous", "interactive", "wip"] };

  const ok = await step0aRebase(projectDir, "proj", ["wip/tooltips"], "master", { _config: config });

  equal(ok, true);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], featureWt).stdout.trim(), "wip/tooltips");
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], projectDir).stdout.trim(), "master");
});
