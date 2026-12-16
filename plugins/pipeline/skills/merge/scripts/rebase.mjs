// Step 0a — git rebase + index.lock retry helpers.
// Mirrors merge.py: run_git, _with_lock_wait, _precheck_lock_for_rebase,
// _git_*_with_retry, _detect_default_branch, step_0a_rebase.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { featureWorktreePath } from "../../../src/worktree-paths.mjs";
import { branchSlug } from "./branch-slug.mjs";

export class GitError extends Error {}

// ── Git subprocess ─────────────────────────────────────────────────────────────

export function runGit(args, cwd, { check = true, capture = true } = {}) {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: capture ? ["pipe", "pipe", "pipe"] : ["inherit", "inherit", "inherit"],
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? result.error?.message ?? "";
  if (check && result.status !== 0) {
    throw new GitError(`git ${args.join(" ")} failed in ${cwd}:\n${stderr.trim()}`);
  }
  return { code: result.status ?? 1, stdout, stderr };
}

// ── Lock retry ─────────────────────────────────────────────────────────────────

// A linked worktree's `.git` is a FILE, so `<cwd>/.git/index.lock` can never
// exist there — git keeps the lock in the main repo's admin directory. Ask git
// where it is, and resolve its answer (the main worktree answers with a
// relative `.git/index.lock`) against cwd.
function indexLockPath(cwd) {
  const { stdout } = runGit(["rev-parse", "--git-path", "index.lock"], cwd, { check: false });
  const path = stdout.trim();
  return path ? resolve(cwd, path) : join(cwd, ".git", "index.lock");
}

export async function withLockWait(fn, cwd, { maxRetries = 5, backoffMs = 500, maxWaitMs = 2500 } = {}) {
  let attempt = 0;
  let totalWaitMs = 0;

  while (attempt < maxRetries) {
    try {
      return fn();
    } catch (e) {
      if (!(e instanceof GitError)) throw e;
      const lockFile = indexLockPath(cwd);
      if (existsSync(lockFile) && totalWaitMs < maxWaitMs) {
        attempt++;
        let waitMs = backoffMs * attempt;
        if (totalWaitMs + waitMs > maxWaitMs) waitMs = maxWaitMs - totalWaitMs;
        await sleep(waitMs);
        totalWaitMs += waitMs;
        continue;
      }
      if (existsSync(lockFile)) {
        throw new GitError(
          `git operation failed: .git/index.lock persists after ${maxWaitMs}ms. ` +
          `Lock file: ${lockFile}. Diagnose with: Get-Process git`,
        );
      }
      throw e;
    }
  }
}

export async function precheckLockForRebase(cwd, maxWaitMs = 2500) {
  const lockFile = indexLockPath(cwd);
  const start = Date.now();
  while (existsSync(lockFile) && Date.now() - start < maxWaitMs) {
    await sleep(100);
  }
  if (existsSync(lockFile)) {
    throw new GitError(
      `index.lock still held before rebase after ${maxWaitMs}ms. ` +
      `Lock file: ${lockFile}. Diagnose with: Get-Process git`,
    );
  }
}

// ── Lock-retrying git helpers ──────────────────────────────────────────────────

export async function gitCommitWithRetry(cwd, ...args) {
  return withLockWait(() => runGit(["commit", ...args], cwd, { check: true }), cwd);
}

export async function gitAddWithRetry(cwd, ...paths) {
  return withLockWait(() => runGit(["add", ...paths], cwd, { check: true }), cwd);
}

export async function gitMergeSquashWithRetry(cwd, branch) {
  return withLockWait(() => runGit(["merge", "--squash", branch], cwd, { check: false }), cwd);
}

export async function gitWorktreeWithRetry(cwd, ...args) {
  return withLockWait(() => runGit(["worktree", ...args], cwd, { check: false }), cwd);
}

export async function gitCheckoutWithRetry(cwd, ...args) {
  return withLockWait(() => runGit(["checkout", ...args], cwd, { check: false }), cwd);
}

// ── Branch detection ───────────────────────────────────────────────────────────

// `git ls-remote --symref origin HEAD` names the remote's default branch, e.g.
// "ref: refs/heads/master\tHEAD". Null when origin is unreachable or silent.
export function parseRemoteHead(output) {
  const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(String(output ?? ""));
  return m ? m[1] : null;
}

// A local refs/remotes/origin/HEAD whose remote cannot be reached may be stale — it
// named `main` while the remote's default was `master` — so refusing names the one
// command that refreshes it.
export function staleDefaultRefusal(branch) {
  return `REFUSED: cannot reach origin to confirm the default branch, and the local ` +
    `refs/remotes/origin/HEAD names '${branch}', which may be stale. ` +
    `Run \`git remote set-head origin --auto\`, or pass --target-branch. Nothing was merged.`;
}

// An origin remote exists but gave no answer and no origin/HEAD remains to fall back
// on. init.defaultBranch would be a guess: origin's default may be another branch, and
// a local tracking ref of the guessed name would pass the existence check.
export function unconfirmedDefaultRefusal() {
  return `REFUSED: cannot reach origin to confirm the default branch, and no ` +
    `refs/remotes/origin/HEAD is set. Name the branch explicitly with ` +
    `--target-branch, or run \`git remote set-head origin --auto\`. Nothing was merged.`;
}

// ── Driver git queries ─────────────────────────────────────────────────────────

// Bound the remote-default probe: a slow or unreachable origin must not stall the
// driver before it emits its command. A timeout is a "no answer", which the target
// resolver refuses on rather than guessing.
export const REMOTE_PROBE_TIMEOUT_MS = 10_000;
export function gitTimeoutMs(args) {
  return args[0] === "ls-remote" ? REMOTE_PROBE_TIMEOUT_MS : undefined;
}

// Trimmed stdout, empty on any failure. A killed probe (timeout) reads as no answer.
export function gitQuery(args, cwd, timeoutMs = gitTimeoutMs(args)) {
  const r = spawnSync("git", args, { encoding: "utf8", windowsHide: true, cwd, timeout: timeoutMs });
  return r.status === 0 ? (r.stdout ?? "").trim() : "";
}

export function branchExists(projectDir, branch) {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: projectDir,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return r.status === 0;
}

export function detectDefaultBranch(projectDir) {
  const candidates = [];

  const sym = spawnSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], {
    cwd: projectDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  });
  if (sym.status === 0) candidates.push(sym.stdout.trim().split("/").pop());

  const cfg = spawnSync("git", ["config", "init.defaultBranch"], {
    cwd: projectDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  });
  if (cfg.status === 0 && cfg.stdout.trim()) candidates.push(cfg.stdout.trim());

  candidates.push("main", "master");

  const seen = new Set();
  for (const c of candidates) {
    if (seen.has(c)) continue;
    seen.add(c);
    if (branchExists(projectDir, c)) return c;
  }
  throw new GitError(
    `no usable default branch in ${projectDir}: tried ` +
    `${[...seen].map(s => `'${s}'`).join(", ")}, none exist locally`,
  );
}

// ── Step 0a ────────────────────────────────────────────────────────────────────

// Every registered worktree, from one `worktree list` listing. `-z` keeps
// paths unquoted. A failed listing throws with git's stderr.
function listWorktrees(projectRoot) {
  const { stdout } = runGit(["worktree", "list", "--porcelain", "-z"], projectRoot);
  const records = [];
  let record = null;
  for (const field of stdout.split("\0")) {
    if (field.startsWith("worktree ")) {
      record = { path: field.slice("worktree ".length), detached: false, branch: null };
      records.push(record);
    } else if (field === "detached" && record) {
      record.detached = true;
    } else if (field.startsWith("branch refs/heads/") && record) {
      record.branch = field.slice("branch refs/heads/".length);
    }
  }
  return records;
}

// The worktree currently checking out `branch`, or null. Asks git rather than deriving a path:
// a worktree's directory need not match its branch. A listing that fails throws with git's
// stderr — only a successful listing with no match is null.
export function worktreeFor(projectRoot, branch, _rebaseState = rebaseState) {
  const records = listWorktrees(projectRoot);
  for (const { path, branch: checkedOut } of records) {
    if (checkedOut === branch) return path;
  }
  // A paused rebase lists its worktree as `detached` and keeps the branch in
  // `head-name`; only a detached record can hold one, so probe no other.
  for (const { path, detached } of records) {
    if (detached && _rebaseState(path)?.headName === `refs/heads/${branch}`) return path;
  }
  return null;
}

// Every paused rebase whose branch identity cannot be read. A paused rebase
// detaches HEAD, so `worktree list` hides its branch; if `head-name` is also
// missing, nothing says which branch (if any) it owns. Ownership is unknown, so
// no requested branch can be shown to be a different one: any of them may be the
// one the paused worktree holds. Such a state must block step 0a for every
// branch, before any checkout or replay — the branch can be free to check out
// at the project root while its real worktree stays detached, and rebasing it
// there would advance it under the paused operation. A paused `git am` is not a
// rebase: it shares `rebase-apply` but marks `applying`, and owns no branch.
function unownedPausedRebases(projectRoot) {
  const unowned = [];
  for (const { path, detached } of listWorktrees(projectRoot)) {
    if (!detached) continue;
    const state = rebaseState(path);
    if (state && !state.isAm && state.headName === null) {
      unowned.push({ worktree: path, state: state.path });
    }
  }
  return unowned;
}

// The rebase state in progress in `cwd`, as `{ path, headName, isAm }`, or null.
// Both backends keep it in one of two admin paths, and a paused replay records
// the branch in `head-name`. Branch lookup and the step 0a guard share this one
// probe, so they cannot disagree about whether a rebase is paused.
function rebaseState(cwd) {
  for (const state of ["rebase-merge", "rebase-apply"]) {
    const { code, stdout } = runGit(["rev-parse", "--git-path", state], cwd, { check: false });
    const dir = stdout.trim();
    if (code !== 0 || !dir) continue;
    const path = resolve(cwd, dir);
    if (!existsSync(path)) continue;
    let headName = null;
    try { headName = readFileSync(join(path, "head-name"), "utf8").trim() || null; } catch { /* no head-name to read */ }
    // git-sh-prompt tells the two rebase-apply users apart the same way: an
    // `applying` marker means `git am`, `rebasing` (or neither) means a rebase.
    const isAm = state === "rebase-apply" && existsSync(join(path, "applying"));
    return { path, headName, isAm };
  }
  return null;
}

// `git rebase` keeps its in-progress state in one of these two admin paths. A
// refusal to start leaves neither behind, so a state path that exists after a
// failure means the rebase began and a commit failed to replay. Before a rebase
// starts, the same path means an operation is already paused.
function rebaseStatePath(cwd) {
  return rebaseState(cwd)?.path ?? null;
}

function rebaseInProgress(cwd) {
  return rebaseStatePath(cwd) !== null;
}

export async function step0aRebase(projectRoot, project, branches, targetBranch, { _config } = {}) {
  // Before any branch is checked out or replayed: a paused rebase whose head-name
  // is unreadable cannot be attributed to a branch, so it may own any of the
  // requested branches — including one whose lookup finds it attached elsewhere.
  // No branch name may be inferred for it; the operator resolves it where it sits.
  const unowned = unownedPausedRebases(projectRoot);
  if (unowned.length > 0) {
    const where = unowned.map((o) => `${o.worktree} (${o.state})`).join(", ");
    const recover = unowned.map((o) =>
      `\`git -C "${o.worktree}" rebase --continue\` (or \`--skip\`) or ` +
      `\`git -C "${o.worktree}" rebase --abort\``).join("; ");
    const requested = branches.join(", ") || "any branch";
    process.stderr.write(
      `BLOCKER: a rebase is paused in ${where} without a readable head-name, so step 0a ` +
      `cannot tell which branch it owns. Refusing to rebase ${requested}: its real ` +
      `worktree may be detached there. Finish or abort that rebase in the worktree that ` +
      `holds it — ${recover} — then re-run the merge.\n`,
    );
    return false;
  }

  for (const branch of branches) {
    const slug = branchSlug(branch, _config);
    const located = worktreeFor(projectRoot, branch);
    const wt = located
      ?? featureWorktreePath({ project, projectRoot, feature: slug, _config });
    const target = existsSync(wt) ? wt : projectRoot;

    // A rebase paused at an `edit` stop (interactive or `--exec`) leaves a clean
    // tree, so the checkout below would succeed and its state would survive into
    // the new rebase. That rebase then refuses to start, and the abort in the
    // failure path would discard an operation step 0a never began.
    const existing = rebaseStatePath(target);
    if (existing) {
      process.stderr.write(
        `BLOCKER: a rebase is already in progress in ${target} (${existing}). ` +
        `Refusing to start another, or to abort one step 0a did not begin. ` +
        `Resume it with \`git -C "${target}" rebase --continue\` (or \`--skip\`), ` +
        `or discard it with \`git -C "${target}" rebase --abort\`, then re-run the merge.\n`,
      );
      return false;
    }

    process.stdout.write(`[0a] Rebasing ${branch} on ${targetBranch} (in ${target})\n`);

    const co = await gitCheckoutWithRetry(target, branch);
    if (co.code !== 0) {
      process.stderr.write(`BLOCKER: cannot checkout ${branch} in ${target}\n`);
      process.stderr.write(co.stderr.trim() + "\n");
      return false;
    }

    runGit(["fetch", "origin", targetBranch], target, { check: false });

    try {
      await precheckLockForRebase(target);
    } catch (e) {
      process.stderr.write(`BLOCKER: ${e.message}\n`);
      return false;
    }

    const result = runGit(["rebase", targetBranch], target, { check: false });
    if (result.code !== 0) {
      const gitError = result.stderr.trim() || result.stdout.trim();
      // A failed rebase is one of two things: it started and a commit failed to
      // replay (rebase state exists), or it refused to start — a dirty worktree
      // or a held lock (a pre-existing rebase was rejected before the checkout,
      // so any state here is this step's own). A refusal is not a replay
      // conflict, so it must fail the step instead of reaching the merge-tree probe.
      if (!rebaseInProgress(target)) {
        process.stderr.write(`BLOCKER: rebase could not start in ${branch}\n`);
        process.stderr.write(gitError + "\n");
        return false;
      }
      // A branch that merged the target into itself replays commits already on
      // it and can conflict even when a 3-way squash applies cleanly. Only a
      // started conflict whose abort succeeds is evidence of that case.
      const abort = runGit(["rebase", "--abort"], target, { check: false });
      if (abort.code !== 0) {
        process.stderr.write(`BLOCKER: rebase conflict in ${branch}, and aborting it failed\n`);
        process.stderr.write((abort.stderr.trim() || gitError) + "\n");
        return false;
      }
      const probe = runGit(["merge-tree", "--write-tree", targetBranch, branch], target, { check: false });
      if (probe.code === 0) {
        process.stderr.write(
          `[0a] rebase of ${branch} conflicted, but git merge-tree reports a clean 3-way result; ` +
          `continuing with the 3-way squash\n`,
        );
        continue;
      }
      process.stderr.write(`BLOCKER: rebase conflict in ${branch}\n`);
      process.stderr.write(gitError + "\n");
      return false;
    }
  }
  return true;
}
