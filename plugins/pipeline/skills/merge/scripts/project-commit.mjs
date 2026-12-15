// Step 7 and the dirty-tree pre-check for merge.mjs — the project commit, the
// write set that pre-check compares against, and the rollback reset.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { runGit, gitAddWithRetry, gitCommitWithRetry } from "./rebase.mjs";
import { branchSlug, repoRelativePath } from "./plan-files.mjs";
import { logOut, logErr } from "./merge-step5.mjs";
import { loadPipelineConfig } from "../../../src/pipeline-config.mjs";
// ── Step 7 — Commit project ───────────────────────────────────────────────────
// (Renamed from "Commit CLAUDE repo" — commits plan file moves in project repo)

export async function step7CommitProject(projectDir, branches, { plansDir = null, planFiles = null, archiveMoves = [], _config } = {}) {
  // When the caller knows which plans this merge edited or moved, stage only those:
  // a shared checkout may hold another session's edits elsewhere under plans/. Each
  // path is staged individually so `git add` never sweeps the plans directory.
  // Step 6b's archives are this merge's writes too — stage both sides of each rename.
  let pathspec = null;
  if (planFiles || archiveMoves.length) {
    const archived = archiveMoves.flatMap(({ src, dest }) => [planRelativePath(projectDir, src), planRelativePath(projectDir, dest)]);
    pathspec = [...planWritePaths(projectDir, planFiles ?? {}), ...archived].filter(rel => rel && pathIsKnown(projectDir, rel));
    if (!pathspec.length) {
      logOut("[7] Nothing to commit in project repo");
      return false;
    }
    await gitAddWithRetry(projectDir, "--", ...pathspec);
  } else {
    // Stage the plans directory — use plansDir if provided, else default to <projectDir>/plans
    const resolvedPlansDir = plansDir || join(projectDir, "plans");
    if (existsSync(resolvedPlansDir)) {
      // Only stage plansDir when it lives inside projectDir. An external plansDir
      // belongs to a different git repo; staging it from here fails and is not our job.
      // repoRelativePath returns the on-disk case: a wrong-case add stages nothing.
      const rel = repoRelativePath(projectDir, resolvedPlansDir);
      if (rel) {
        await gitAddWithRetry(projectDir, rel);
      } else {
        logOut(`[7] plansDir '${resolvedPlansDir}' is outside projectDir — skipping git add in project repo`);
      }
    }
  }

  // Filter ?? (untracked) lines before deciding whether to commit
  const statusArgs = ["status", "--porcelain"];
  if (pathspec) statusArgs.push("--", ...pathspec);
  const status = runGit(statusArgs, projectDir).stdout;
  const tracked = status.split("\n").filter(l => l && !l.startsWith("??"));
  if (!tracked.length) {
    logOut("[7] Nothing to commit in project repo");
    return false;
  }

  const cfg = _config ?? loadPipelineConfig();
  const title = `Close ${branches.map((branch) => branchSlug(branch, cfg)).join(", ")}: update plans, move to complete/`;
  if (pathspec) {
    await gitCommitWithRetry(projectDir, "-m", title, "--", ...pathspec);
  } else {
    await gitCommitWithRetry(projectDir, "-m", title);
  }
  logOut(`[7] Committed: ${title}`);
  return true;
}

// ── Dirty-tree pre-check ─────────────────────────────────────────────────────

// Every path with a staged change. Any staged path blocks the merge: the squash
// commit records the whole index, so an unrelated staged file would ride into it.
function stagedPaths(projectDir) {
  return runGit(["diff", "--cached", "--name-only"], projectDir, { check: false })
    .stdout.split("\n").map(l => l.trim()).filter(Boolean);
}

// Every path with an unstaged modification to a tracked file.
function unstagedPaths(projectDir) {
  return runGit(["diff", "--name-only"], projectDir, { check: false })
    .stdout.split("\n").map(l => l.trim()).filter(Boolean);
}

// Pre-check verdict: any staged path blocks, and an unstaged path blocks when it is
// one this merge will write. Only unrelated unstaged paths may pass through.
export function dirtyTreeVerdict(projectDir, writeSet) {
  const staged = stagedPaths(projectDir);
  const stagedSet = new Set(staged);
  const { intersecting, unrelated } = partitionDirtyPaths(unstagedPaths(projectDir), writeSet);
  return {
    staged,
    blocking: [...new Set([...staged, ...intersecting])],
    unrelated: unrelated.filter(p => !stagedSet.has(p)),
  };
}

// Repo-relative path for a plan file this merge may create or delete. repoRelativePath
// needs the file to exist; a path step 6 has already moved is resolved through its
// (existing) parent so the old name still stages as a deletion, in on-disk case.
function planRelativePath(projectDir, abs) {
  const direct = repoRelativePath(projectDir, abs);
  if (direct) return direct.split("\\").join("/");
  try {
    const parent = realpathSync.native(dirname(abs));
    const rel = relative(realpathSync.native(projectDir), join(parent, basename(abs)));
    if (!rel || isAbsolute(rel) || rel.split(sep)[0] === "..") return null;
    return rel.split(sep).join("/");
  } catch { return null; }
}

// The plan files this merge edits and moves: each plan and its -test-plan.md at the
// plans/ source and in complete/.
export function planWritePaths(projectDir, planFiles = {}) {
  const paths = new Set();
  const addPlan = (abs) => {
    const rel = planRelativePath(projectDir, abs);
    if (rel) paths.add(rel);
  };
  for (const plan of Object.values(planFiles)) {
    if (!plan) continue;
    const stem = basename(plan, ".md");
    addPlan(plan);
    addPlan(join(dirname(plan), `${stem}-test-plan.md`));
    addPlan(join(dirname(plan), "complete", basename(plan)));
    addPlan(join(dirname(plan), "complete", `${stem}-test-plan.md`));
  }
  return paths;
}

// Whether git accepts a repo-relative path: it exists on disk, or it is tracked and
// was deleted (step 6's move). An unknown path makes `git add` exit 128.
function pathIsKnown(projectDir, rel) {
  if (existsSync(join(projectDir, rel))) return true;
  return runGit(["ls-files", "--error-unmatch", "--", rel], projectDir, { check: false }).code === 0;
}

// The paths this merge will write: each branch's changes against the target, the files
// step 5's target checkout overwrites (HEAD vs target), plus the plan files step 3 edits
// and step 6 moves (and their complete/ destinations).
export function mergeWriteSet(projectDir, branches, targetBranch, planFiles = {}, extraPlanPaths = []) {
  const paths = new Set();
  const ranges = [["HEAD", targetBranch], ...branches.map((b) => [`${targetBranch}...${b}`])];
  for (const range of ranges) {
    const diff = runGit(["diff", "--name-only", "--no-renames", ...range], projectDir, { check: false }).stdout;
    for (const line of diff.split("\n")) if (line.trim()) paths.add(line.trim());
  }
  for (const rel of planWritePaths(projectDir, planFiles)) paths.add(rel);
  for (const abs of extraPlanPaths) {
    const rel = planRelativePath(projectDir, abs);
    if (rel) paths.add(rel);
  }
  return paths;
}

// Unrelated unstaged paths cannot be disturbed by the merge, so only an intersection blocks.
export function partitionDirtyPaths(dirty, writeSet) {
  const intersecting = [];
  const unrelated = [];
  for (const p of dirty) (writeSet.has(p) ? intersecting : unrelated).push(p);
  return { intersecting, unrelated };
}

// Abort a failed merge. `reset --merge` keeps working-tree edits the merge did not
// touch; `--hard` would discard them. When it cannot proceed, name the manual
// recovery — never fall back to `--hard`.
export function resetProjectHead(projectRoot, projectPreSha) {
  const short = projectPreSha.slice(0, 7);
  const reset = runGit(["reset", "--merge", projectPreSha], projectRoot, { check: false });
  if (reset.code === 0) return true;
  logErr(`  BLOCKER — git reset --merge ${short} failed: ${reset.stderr.trim()}`);
  logErr(`  Uncommitted changes were left untouched. Recover manually in ${projectRoot}:`);
  logErr(`    git -C ${projectRoot} status`);
  logErr(`    git -C ${projectRoot} reset --merge ${short}`);
  return false;
}
