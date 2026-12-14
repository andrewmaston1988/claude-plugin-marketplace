// Step 0a must rebase a branch in whatever worktree has it checked out. The
// feature-worktree template is plan-stem derived, so it cannot find an
// `interactive/*` branch: falling back to the project root then fails
// "already used by worktree" (exit 3).
import "../../../tests/helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { step0aRebase, worktreeFor, runGit } from "./rebase.mjs";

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

test("worktreeFor reads a path git would quote, unquoted", (t) => {
  // A non-ASCII name is C-quoted by plain --porcelain; -z leaves it as written.
  const { projectDir, wt } = makeRepoWithInteractiveWorktree(t, "naïve x");

  equal(slashes(worktreeFor(projectDir, "interactive/x")), slashes(wt));
});

test("step0a rebases an interactive branch in the linked worktree that has it", async (t) => {
  const { projectDir, wt } = makeRepoWithInteractiveWorktree(t);

  const ok = await step0aRebase(projectDir, "proj", ["interactive/x"], "master");

  equal(ok, true);
  equal(runGit(["rev-parse", "--abbrev-ref", "HEAD"], wt).stdout.trim(), "interactive/x");
});
