// What prune destroys, split from the measurement in prune.mjs: clearing an unlinked
// leftover, removing a tree and its branch, dropping the dead record, and the emptied
// parents a swept tree leaves. Every destructive step requires a positive ownership
// verdict, re-asked against the current disk at the commit point.
import { dirname } from "node:path";
import { conflictRemedy, dropTreeRecord, listTreeRecords } from "./worktree.mjs";
import { isUnderRoot, normalizeForCompare } from "./roots.mjs";
import { canonicalPath, ownerOf, runScratchDir, treeRoots, worktreeList } from "./prune-discover.mjs";

// Whether a branch still exists: `show-ref --verify` exiting 1 is positive evidence it is
// gone, which is how a deleted branch stops reading as "unmeasurable". Any other failure
// fails closed — a lookup that could not run proves nothing.
export function branchState(git, repo, branch) {
  const r = git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repo);
  if (r.status === 0) return "present";
  if (r.status === 1) return "absent";
  return "unknown";
}

// Clearing a leftover directory that is no longer a worktree: drop git's stale registration
// (only `worktree prune` can, and `branch -D` refuses while it stands), remove the directory
// — NON-recursively, so a file that appeared since the plan survives instead of being
// destroyed unmeasured — then the branch, but only once git confirms it exists.
function clearUnlinked(row, git, fs) {
  const failed = [];
  const fail = (reason) => failed.push({ row, reason });
  if (fs.existsSync(row.repo)) {
    const pruned = git(["worktree", "prune"], row.repo);
    if (pruned.status !== 0) fail(pruned.stderr || pruned.stdout || `git exited ${pruned.status}`);
  }
  try {
    fs.rmdirSync(row.path);
  } catch (e) {
    // Gone since the plan: already cleared, and the branch still has to be dealt with.
    if (e.code !== "ENOENT") {
      // Not empty, or the OS refused — either way this row's bytes stay for the operator.
      fail(`could not clear ${row.path}: ${e.code || e.message}`);
      return failed;
    }
  }
  if (!row.branch || !fs.existsSync(row.repo)) return failed;
  const state = branchState(git, row.repo, row.branch);
  // A branch that is already gone is the expected half-finished prune; one whose state
  // could not be read proves nothing, so it is reported rather than forced.
  if (state === "absent") return failed;
  if (state === "unknown") { fail(`could not read the state of branch ${row.branch}`); return failed; }
  const del = git(["branch", "-D", row.branch], row.repo);
  if (del.status !== 0) fail(del.stderr || del.stdout || `git exited ${del.status}`);
  return failed;
}

// `initializing` is git's own marker for a `worktree add` that never finished. It is the one
// lock reason prune overrides: every other lock — or one with no reason — was set on purpose.
const INITIALIZING_LOCK = "initializing";

// A tree's lock state from `git worktree list --porcelain`, read once per repo per execute.
// The listing is git's stable surface; the .git/worktrees/<id>/locked file is internal.
// `known: false` is a git that could not answer, which is NOT an unlocked tree: a lock
// prune never saw is a lock it leaves alone.
function lockReader(git) {
  const byRepo = new Map();
  const locksOf = (repo) => {
    const key = normalizeForCompare(repo);
    if (!byRepo.has(key)) {
      const rows = worktreeList(git, repo);
      byRepo.set(key, rows && new Map(rows.map((row) => [normalizeForCompare(canonicalPath(row.path)), row.lock])));
    }
    return byRepo.get(key);
  };
  return (repo, path) => {
    const locks = locksOf(repo);
    if (!locks) return { known: false, reason: null };
    const reason = locks.get(normalizeForCompare(canonicalPath(path)));
    return { known: true, reason: reason ?? null };
  };
}

// git's refusal names the lock but not the way out of it. Quoted, so a path with a space
// is one argument in every shell the operator may paste it into.
function withUnlockHint(reason, lock, path) {
  if (!lock.known || lock.reason === null) return reason;
  const why = lock.reason ? `lock reason: ${lock.reason}` : "no reason recorded";
  return `${reason}\n  the tree is locked (${why}) — git worktree unlock "${path}" frees it, if you mean to`;
}

// Ownership is positive: a row is removable only when its verdict names the very run dir
// prune was asked to prune. Missing, undefined and null all refuse — testing `!== null`
// alone would let a field dropped between discovery and the builders through. An ambiguous
// row names both run dirs and the way out, never `swarm migrate-home` alone: the mover
// refuses this same state.
function ownershipRefusal(row, resultsDir) {
  const what = row.path != null ? row.path : `branch ${row.branch}`;
  const shared = Array.isArray(row.sharedWith) && row.sharedWith.length ? ` — the same <project>/<run> tail is also at ${row.sharedWith.join(", ")}` : "";
  const dirs = [resultsDir, ...(Array.isArray(row.sharedWith) ? row.sharedWith : [])].filter(Boolean);
  return `refusing to remove ${what}: ${resultsDir ? `it is not owned by ${resultsDir}` : "no run dir was given"}${shared}; ${conflictRemedy(dirs)}.`;
}

// Destroy in order: the worktree directory, then the branch it sat on — a row
// whose repo is gone skips git entirely and is just removed from disk. Returns the
// rows git refused with its own words, so a caller reports what happened, not what
// it asked for.
export function execute(rows, git, fs, { resultsDir, cfg, home, heartbeatMs, isSkeleton, _mutationWaitMs } = {}) {
  const records = resultsDir ? listTreeRecords(resultsDir, { fs }) : [];
  const failed = [];
  const fail = (row, r) => failed.push({ row, reason: r.stderr || r.stdout || `git exited ${r.status}` });
  const failText = (row, reason) => failed.push({ row, reason });
  const lockOf = lockReader(git);
  // A tree record naming a path now gone records nothing. A busy fence defers only the
  // record: the tree is already removed, so the row is surfaced and the batch goes on.
  const dropRecord = (row) => {
    if (!resultsDir || fs.existsSync(row.path)) return;
    for (const record of records) {
      if (normalizeForCompare(record.path) === normalizeForCompare(row.path)) {
        const busy = dropTreeRecord(resultsDir, record.name, { fs, path: row.path, waitMs: _mutationWaitMs });
        if (busy) failText(row, `removed the tree, but its record ${record.name} could not be dropped now — ${busy.message}`);
      }
    }
  };
  // Discovery's verdict is a snapshot: a sibling run can record this same tree before the
  // unlink. Re-ask at the destructive step and refuse a verdict today's disk no longer
  // returns — ownership this run cannot hold stably is never permission to destroy. The
  // pruned run's own store is memoized; sibling stores are re-read fresh so mid-pass claims are seen.
  const recordMemo = resultsDir ? new Map([[normalizeForCompare(resultsDir), records]]) : null;
  const stillOwned = (row) => {
    if (row.path == null) return true;
    const verdict = ownerOf(resultsDir, row.path, { home, heartbeatMs, isSkeleton, recordMemo, freshSiblings: true, fs });
    return verdict != null && normalizeForCompare(verdict) === normalizeForCompare(resultsDir);
  };
  for (const row of rows) {
    // Positive ownership is required before every destructive step below. `resultsDir ==
    // null` refuses outright, so `undefined === undefined` can never pass as ownership.
    if (resultsDir == null || row.owner !== resultsDir || !stillOwned(row)) {
      failed.push({ row, reason: ownershipRefusal(row, resultsDir) });
      continue;
    }
    if (row.path != null && row.unlinked) {
      failed.push(...clearUnlinked(row, git, fs));
      dropRecord(row);
      continue;
    }
    // A branch-only row has nothing on disk: its repo's own ref is the whole row.
    if (row.path == null) {
      if (!fs.existsSync(row.repo)) continue;
      const del = git(["branch", "-D", row.branch], row.repo);
      if (del.status !== 0) fail(row, del);
      continue;
    }
    if (!fs.existsSync(row.repo)) {
      fs.rmSync(row.path, { recursive: true, force: true });
    } else if (row.missing) {
      // A missing tree may be locked by a killed `worktree add`; only -f -f removes one.
      const rm = git(["worktree", "remove", "-f", "-f", row.path], row.repo);
      // A tree git kept still holds the branch; asking for it adds only a second error.
      if (rm.status !== 0) { fail(row, rm); continue; }
      if (row.branch) {
        const del = git(["branch", "-D", row.branch], row.repo);
        if (del.status !== 0) fail(row, del);
      }
    } else {
      const lock = lockOf(row.repo, row.path);
      // Only a lock positively read as `initializing` earns the double force. Every other
      // lock — and every lock prune could not read — keeps the single force git refuses
      // under, and the failure names the unlock.
      const double = lock.known && lock.reason === INITIALIZING_LOCK;
      const rm = git(["worktree", "remove", ...(double ? ["-f", "-f"] : ["--force"]), row.path], row.repo);
      if (rm.status !== 0) { failText(row, withUnlockHint(rm.stderr || rm.stdout || `git exited ${rm.status}`, lock, row.path)); continue; }
      if (row.branch) {
        const del = git(["branch", "-D", row.branch], row.repo);
        if (del.status !== 0) fail(row, del);
      }
    }
    dropRecord(row);
  }
  if (resultsDir) removeEmptyTreeParents(resultsDir, cfg, fs);
  return { failed };
}

function removeEmptyTreeParents(resultsDir, cfg, fs) {
  // One treeRootFor/runScratchDir pair would leave the old root's emptied <run>/<project>
  // parents behind after the flip; every root the reader lists gets its parents tried.
  for (const root of treeRoots(cfg)) {
    const runDir = runScratchDir(resultsDir, { ...(cfg || {}), treeRoot: root });
    if (runDir === root || !isUnderRoot(runDir, root)) continue;
    try { fs.rmdirSync(runDir); } catch { continue; }
    const projectDir = dirname(runDir);
    if (projectDir !== root && isUnderRoot(projectDir, root)) {
      try { fs.rmdirSync(projectDir); } catch { /* non-empty parents belong to their remaining trees */ }
    }
  }
}
