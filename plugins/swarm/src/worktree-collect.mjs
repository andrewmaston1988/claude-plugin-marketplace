// The tree-collection verdict: after a leaf runs, an unchanged tree is swept and its
// record dropped; a changed one is kept for the operator. `git` is injected by
// worktree.mjs, which owns the shared runner, so this module never imports it back.
import { unlandedCount } from "./landed.mjs";
import { dropTreeRecord } from "./worktree-record.mjs";

export function makeCollect(git) {
  // Sweep unchanged worktrees and keep changed ones. `isChainFollower` protects a reused
  // shared chain tree from being swept; `isIntegrateSource` removes the worktree dir but
  // keeps its branch ref so downstream `git merge` sees it even when empty.
  function collect(task, cfg, wt, { isChainFollower = false, isIntegrateSource = false, _git = git, _mutationWaitMs } = {}) {
    const status = _git(["status", "--porcelain"], wt.path, { timeout: 60000 });
    const headNow = _git(["rev-parse", "HEAD"], wt.path, { timeout: 60000 });
    const changed = status.stdout !== "" || (headNow.status === 0 && headNow.stdout !== wt.head);

    // Destroy only a tree that carries nothing: a leaf changing nothing of its OWN
    // may still sit on a branch holding earlier phases' commits (or an integrate node's
    // merges), and `branch -D` would take them with it. `isChainFollower` only sees THIS
    // plan's group, so ask git as well — and only when a sweep is still possible.
    const sweepable = !changed && !(wt.reused && isChainFollower);
    if (sweepable
      && unlandedCount(wt.branch, wt.repo, { prefix: cfg.worktreeBranchPrefix || "swarm/", gitRunner: _git, extraBases: [] }) === 0) {
      _git(["worktree", "remove", "--force", wt.path], wt.repo, { timeout: 60000 });
      if (!isIntegrateSource) _git(["branch", "-D", wt.branch], wt.repo, { timeout: 60000 });
      // Drop the tree record alongside the swept tree; a busy fence defers to runEndCleanup.
      const deferred = wt.resultsDir ? dropTreeRecord(wt.resultsDir, wt.name, { path: wt.path, waitMs: _mutationWaitMs }) : null;
      return {
        kept: false, branchKept: isIntegrateSource, branch: wt.branch, path: wt.path,
        ...(deferred && { recordCleanup: { retryable: true, error: deferred.message } }),
      };
    }

    // Diff against the start HEAD covers both committed and uncommitted changes.
    const diffstat = _git(["diff", "--stat", wt.head], wt.path, { timeout: 60000 });
    return {
      kept: true,
      branch: wt.branch,
      path: wt.path,
      porcelain: status.stdout,
      diffstat: diffstat.stdout,
      uncommitted: measureUncommitted(wt, _git),
    };
  }

  // What the leaf left outside git history. `--untracked-files=all` so a new directory
  // counts its files, not one path. Commits ahead is a plain rev-list count, not the
  // landed check, which answers Infinity when git fails.
  function measureUncommitted(wt, runner) {
    const dirty = runner(["status", "--porcelain", "--untracked-files=all"], wt.path, { timeout: 60000 });
    const ahead = runner(["rev-list", "--count", `${wt.head}..HEAD`], wt.path, { timeout: 60000 });
    // null, not 0: a status git could not answer must never read as a clean tree.
    const files = dirty.status === 0 ? dirty.stdout.split(/\r?\n/).filter(Boolean).length : null;
    return { files, commitsAhead: ahead.status === 0 ? Number(ahead.stdout) || 0 : 0 };
  }

  return collect;
}
