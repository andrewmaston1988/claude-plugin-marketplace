// `swarm prune` — delete a finished run's kept worktrees and branches at once, keeping
// and naming every row that still holds unlanded or uncommitted work. A live run is
// refused. Split out of swarm.mjs, which now just dispatches to it. The CLI-wide usage
// text stays in swarm.mjs and is passed in, so a bare `prune` still prints the same
// block as every other bad invocation.
import { resolve } from "node:path";
import { getConfig, swarmHome } from "../src/config.mjs";
import { claimEngine, lockRefusal, migrationLockLive, migrationRefusal, releaseEngine, startLeaseRefresher, unstartedRunSkeleton, verifyEngineClaim } from "../src/engine-lock.mjs";
import { bindEngineClaim, unbindEngineClaim } from "../src/engine-claim-guard.mjs";
import { rollbackClaimDirs } from "../src/empty-chain.mjs";
import { readTaken } from "../src/taken.mjs";
import { writeSummary } from "../src/results.mjs";
import { plan as planPrune, execute as executePrune, formatPrune, workCounts, blockers as pruneBlockers, isHeldBack, makeGit, runForPrune, checkoutBase, pruneRefusal } from "../src/prune.mjs";
import { wslDeps } from "../src/prune-wsl.mjs";
import { branchState } from "../src/prune-execute.mjs";
import { reclaimTree } from "../src/reclaim.mjs";
import { lockPath, classifyLock, gitRunning } from "../src/stale-lock.mjs";
import { out, err } from "../src/ui.mjs";

export async function cmdPrune(rest, { usage, _reclaimTree = reclaimTree, _platform = process.platform, _spawnSync, _startLeaseRefresher = startLeaseRefresher, _claimEngine = claimEngine } = {}) {
  // The dir is the first non-flag arg, so `prune --dry-run <dir>` and
  // `prune <dir> --dry-run` mean the same thing.
  const target = rest.find((a) => !a.startsWith("--"));
  if (!target) { err(usage); return 1; }
  const dir = resolve(target);
  const dryRun = rest.includes("--dry-run");
  const fs = await import("node:fs");
  const cfg = getConfig();
  // One lease for every liveness question this prune asks: discovery classifies a
  // same-name sibling as a dead skeleton (or a live claim) against the CONFIGURED
  // heartbeat, not stale()'s 15 s default, so a slow run is never merged as empty.
  const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
  const refusal = pruneRefusal(dir, cfg);
  if (refusal) { err(refusal); return 1; }

  const { spawnSync } = _spawnSync ? { spawnSync: _spawnSync } : await import("node:child_process");
  // A killed run wrote no summary.json; prune must tolerate that and never invent one.
  // `cfg` reaches the tree scan: a custom `treeRoot` is where this run's trees are, so
  // without it the both-root `reposOfTrees` scan cannot name a recordless tree's repo.
  const built = runForPrune(dir, { fs, spawnSync, cfg });
  if (built.error) { err(`swarm: ${built.error}`); return 1; }
  const { run, summary, hadSummary } = built;
  const kept = Array.isArray(summary?.worktreesKept) ? summary.worktreesKept : [];
  const git = makeGit(spawnSync);
  const prefix = cfg.worktreeBranchPrefix || "swarm/";
  // The invoking checkout's HEAD is the one base a port made in a separate worktree
  // leaves behind — but only when it is this repo on a named non-swarm branch. A forwarded
  // prune adds the requester's default-branch tips the WSL service proved its clones hold.
  const extraBases = [checkoutBase(git, process.cwd(), run.repos, prefix), ...envBases(process.env.SWARM_LANDED_BASES)].filter(Boolean);

  // The taken log lives per repo and a run may span several: merge what each one holds.
  // A repo with no log contributes nothing, and prune behaves exactly as before.
  const taken = new Map();
  for (const toplevel of run.repos) {
    for (const [key, record] of readTaken({ home: swarmHome(), toplevel, fs })) taken.set(key, record);
  }

  // One route for the whole prune. A mirrored WSL run's trees, repo and bytes live in the
  // distro, and plan, execute, the after-check and the summary rewrite must all ask that
  // same distro: a local execute would remove an absent Windows path, call it gone, and
  // drop the row while the worktree and branch survive. Inside the distro (linux) the
  // local git and fs already see those paths, so the route stays local there.
  const deps = _platform === "win32" ? wslDeps(dir, git, fs, cfg) : { git, fs };
  // The report describes every row, so it never stops at a blocker or a clock.
  const { rows } = planPrune(run, deps.git, deps.fs, {
    cfg, extraBases, measureBytes: true, measureWsl: false, stopAtBlocker: false, deadline: Infinity, taken,
    heartbeatMs, isSkeleton: unstartedRunSkeleton,
  });
  if (!rows.length) {
    out(`swarm: ${dir} has no kept worktrees or branches — nothing to prune.`);
    return 0;
  }
  // Partial prune: a blocked row is kept and never touched, and never stops the clean ones.
  // A directory that is no longer a worktree and holds anything at all is held back before
  // `--discard-unlanded` is even consulted: git cannot say what those bytes are, so the
  // flag that destroys unlanded work has nothing to claim about them.
  const discard = rest.includes("--discard-unlanded");
  const heldBack = rows.filter(isHeldBack);
  const prunable = rows.filter((row) => !heldBack.includes(row));
  const blocked = pruneBlockers(prunable);
  const go = discard ? prunable : prunable.filter((row) => !blocked.includes(row));
  const stay = [...(discard ? [] : blocked), ...heldBack];
  // Held-back and branch-only rows land here; `--discard-unlanded` puts those in `go`.
  // Reclaim is destructive too, so it takes the same positive ownership gate as removal:
  // only a row this run owns (`row.owner === resultsDir`) may have its ignored dirs
  // stripped. A shared tail (`owner: null`) or a lost field is refused, so a non-owner
  // prune never strips a sibling run's target/ or node_modules/.
  // Existence is asked through `deps`, not the host: a kept WSL tree lives only in the
  // distro, and a host probe reads that populated path as absent.
  const reclaimNames = Array.isArray(cfg.reclaimDirs) ? cfg.reclaimDirs : [];
  const reclaimable = reclaimNames.length
    ? stay.filter((row) => row.owner === dir && row.path && !heldBack.includes(row) && deps.fs.existsSync(row.path))
    : [];

  if (dryRun) {
    if (go.length) out(formatPrune(go, { dryRun: true }));
    const clearing = go.filter((row) => row.unlinked);
    if (clearing.length) {
      out(`swarm: would clear ${dirCount(clearing.length, "directory", "directories")} left behind by a lost worktree link:`);
      for (const row of clearing) out(`  ${row.path}`);
    }
    // The same matcher a live prune uses, with a sink that removes nothing. It rides the
    // routed fs, so a distro tree is listed and sized in the distro exactly as it is live.
    const noRemove = { existsSync: (p) => deps.fs.existsSync(p), readdirSync: (...a) => deps.fs.readdirSync(...a), statSync: (...a) => deps.fs.statSync(...a), rmSync: () => {} };
    if (typeof deps.fs.sizeSync === "function") noRemove.sizeSync = (p) => deps.fs.sizeSync(p);
    for (const row of reclaimable) {
      try {
        const planned = _reclaimTree(row.path, reclaimNames, { _git: deps.git, _fs: noRemove });
        if (!planned.removed.length) continue;
        out(`swarm: would reclaim ${sizeText(planned.bytes)} from ${rowLabel(row)}:`);
        for (const entry of planned.removed) out(`  ${entry.path}`);
      } catch (e) {
        err(`could not reclaim ${rowLabel(row)}: ${reasonText(e)}`);
      }
    }
    if (stay.length) {
      out(`swarm: would keep ${rowCount(stay.length)} that still ${stay.length === 1 ? "holds" : "hold"} work:`);
      for (const row of stay) out(`  ${rowLabel(row)}: ${keptDetail(row)}`);
    }
    return 0;
  }

  // Every write below runs under one maintenance authority — the run's engine claim,
  // taken only on the live path after discovery. The liveness read and this claim are not
  // one step, so an engine that appeared refuses it; the mover claims its lease before
  // scanning engine claims, so refuse while it is live: before the claim and again after.
  const refuseMigrating = () => err(`swarm: ${migrationRefusal(swarmHome(), "no run dir may be pruned")}`);
  if (migrationLockLive(swarmHome(), { heartbeatMs })) {
    refuseMigrating();
    return 1;
  }
  const claimed = _claimEngine(dir, { heartbeatMs });
  if (!claimed.ok) {
    err(`swarm: ${lockRefusal(dir, claimed.pid, "pruning", { orphanPath: claimed.orphanPath })}`);
    return 1;
  }
  // The mover may have taken its lease between the read above and this claim: give the
  // claim back rather than write in a directory the mover is about to rename. If it
  // already renamed the dir away, claimEngine's mkdir recreated it — remove that empty chain.
  if (migrationLockLive(swarmHome(), { heartbeatMs })) {
    releaseEngine(dir, claimed.claim);
    rollbackClaimDirs(dir, { home: swarmHome(), created: claimed.created });
    refuseMigrating();
    return 1;
  }
  // Bound for the whole write window, so the claim-guarded writers pass their in-mutex
  // re-verification; unbind before release, so no later write checks a claim that is going
  // away. `releaseEngine` is ownership-checked: a takeover's lock is not ours to unlink.
  bindEngineClaim(dir, claimed.claim, verifyEngineClaim);
  let refresher;
  try {
    // The window runs git worktree removes and recursive reclaims: a foreign host would judge
    // the claim dead after three heartbeats without this refresher and take it over mid-write.
    refresher = _startLeaseRefresher(claimed.claim, { heartbeatMs });
    const { failed } = executePrune(go, deps.git, deps.fs, { resultsDir: dir, cfg, home: swarmHome(), heartbeatMs, isSkeleton: unstartedRunSkeleton });
    const failure = new Map(failed.map(({ row, reason }) => [row, reason]));
    const removed = [];
    const refused = [];
    for (const row of go) {
      if (!failure.has(row) && gone(row, deps.git, deps.fs)) removed.push(row);
      else refused.push({ row, reason: failure.get(row) ?? null });
    }
    // survivors: whatever wasn't just removed and wasn't already gone before we started
    if (hadSummary) writeSummary(dir, { ...summary, worktreesKept: kept.filter((wt) => deps.fs.existsSync(wt.path)) });
    // The rows that stay keep their branch and their work; their build dirs are not that work.
    // Discovery and removal both run through `deps`, so they act where the tree actually is.
    for (const row of reclaimable) {
      try {
        const done = _reclaimTree(row.path, reclaimNames, { _git: deps.git, _fs: deps.fs });
        if (done.removed.length) out(`reclaimed ${sizeText(done.bytes)} from ${rowLabel(row)}`);
      } catch (e) {
        // A reclaim failure never makes a row prunable or changes the exit code.
        err(`could not reclaim ${rowLabel(row)}: ${reasonText(e)}`);
      }
    }
    // The report follows execute: a removal git refused is kept, never printed as freed.
    if (removed.length) out(formatPrune(removed));
    for (const row of stay) err(`  ${rowLabel(row)}: ${keptDetail(row)}`);
    // One probe per prune: every refused row asks the same question, and a second spawnSync
    // cannot change the answer inside one run.
    let probed;
    const anyGitRunning = () => {
      if (probed === undefined) probed = gitRunning(spawnSync, process.platform);
      return probed;
    };
    const lockOf = [];
    for (const { row, reason } of refused) {
      err(`  ${rowLabel(row)}: ${workCounts(row).join(", ") || firstLine(reason) || "still present"}`);
      // git's refusal can carry a second line naming the remedy; stderr is where the
      // operator reads it, so every line is printed, not just the first.
      for (const extra of restLines(reason)) err(`    ${extra}`);
      const path = lockPath(reason);
      const info = path ? classifyLock(path, { fs, gitRunning: anyGitRunning }) : null;
      lockOf.push(info);
      if (info) err(`  ${lockLine(info)}`);
    }
    // Two unrelated causes, two remedies: `stay` rows hold work the operator must land or
    // take, and `--discard-unlanded` is the word that overrides that. A `refused` row is one
    // git itself would not remove (a locked worktree, say) — retrying with the flag re-runs
    // the same removal, so it is never offered there.
    const discardable = stay.filter((row) => !heldBack.includes(row));
    if (discardable.length) {
      err(`swarm: kept ${rowCount(discardable.length)} that still ${discardable.length === 1 ? "holds" : "hold"} work — land or take it and prune again, or pass --discard-unlanded to destroy it`);
    }
    // Nothing a flag can do about these: prune will not delete bytes it cannot account for.
    if (heldBack.length) {
      err(`swarm: ${rowCount(heldBack.length)} kept with a leftover directory prune will not clear — inspect and remove by hand: ${heldBack.map((row) => row.path).join(", ")}`);
    }
    if (refused.length) {
      // Every refused row blocked by the same diagnosable cause is one instruction, not a
      // riddle: name the lock instead of the generic "clear what git names above".
      const allStale = lockOf.every((info) => info?.state === "stale");
      if (allStale) {
        const locks = [...new Set(lockOf.map((info) => info.path))].join(", ");
        err(`swarm: kept ${rowCount(refused.length)} that git refused to remove — the stale lock ${locks} is blocking ${refused.length === 1 ? "it" : "them"}; confirm every writer has stopped, then remove the lock and prune again`);
      } else {
        err(`swarm: kept ${rowCount(refused.length)} that git refused to remove — clear what git names above and prune again`);
      }
    }
    return stay.length || refused.length ? 1 : 0;
  } finally {
    refresher?.stop?.();
    unbindEngineClaim(dir);
    releaseEngine(dir, claimed.claim);
  }
}

// Extra landing bases handed to this engine by the WSL service. Only commit ids survive: the
// service already checked it holds each one, and a malformed value must not make a row unlanded.
function envBases(value) {
  try {
    const list = JSON.parse(value ?? "[]");
    return Array.isArray(list) ? list.filter((sha) => typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha)) : [];
  } catch {
    return [];
  }
}

const rowLabel = (row) => `${row.path ?? "(no tree)"} ${row.branch ?? "(detached)"}`;
// A kept row's taken reason is the actionable half: the count says how much, the reason
// says why it stays (the branch it was ported into, and why that is not proved landed).
const keptDetail = (row) => [
  workCounts(row).join(", "),
  isHeldBack(row) ? `unlinked directory ${row.path} (${dirCount(row.entries, "entry", "entries")})` : null,
  row.taken,
].filter(Boolean).join("; ") || "still present";
const rowCount = (n) => `${n} row${n === 1 ? "" : "s"}`;
// Reclaim frees a handful of dirs, so the unit is MB or kB, not the GB the whole tree reads.
// A routed distro that could not `du` the dir answers `bytes: null`; the dir was still
// removed, but its size is unknown, never a measured zero.
const sizeText = (bytes) => typeof bytes !== "number" ? "size unavailable"
  : bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
    : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} kB`
        : `${bytes} B`;
const reasonText = (e) => e?.message ?? String(e);
const dirCount = (n, word = "directory", plural = `${word}s`) => `${n} ${n === 1 ? word : plural}`;
const firstLine = (text) => (text || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
const restLines = (text) => (text || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(1);

// One line per diagnosed lock: what it is, how big and how old, and what to do about it.
// The process check sees this host only, so no line authorises removal on its own — prune
// never removes one, and a lock a writer on another machine holds is the ref store.
function lockLine(info) {
  if (info.state === "gone") return `${info.path} is a git lock that is already gone — prune again`;
  if (info.state === "stale") {
    return `${info.path} is a stale git lock (${info.size} bytes, ${Math.round(info.ageMs / 1000)} s old)`
      + " — no git process is running on this host; confirm every writer has stopped, then remove that file and prune again";
  }
  if (info.cause === "unreadable") return `${info.path} is a git lock that could not be read — check for a git process, then prune again`;
  const what = `${info.path} is a git lock (${info.size} bytes, ${Math.round(info.ageMs / 1000)} s old)`;
  if (info.cause === "process") return `${what} and git is running on this host, so this lock's owner is unverified — wait for that git to finish, then prune again`;
  if (info.cause === "unknown") return `${what}; the git process check could not run, so its owner is unverified — check for a git process, then prune again`;
  if (info.cause === "content") return `${what} and it has content, so a writer may still hold it — check whether that writer is alive before removing it, then prune again`;
  return `${what} and it is too new to tell — wait a minute, then prune again`;
}

// A row is gone when its tree left the disk, or a branch-only row's ref is positively
// absent. An inspection that failed proves nothing, so the row is not reported as freed.
export function gone(row, git, fs) {
  if (row.path != null) return !fs.existsSync(row.path);
  if (!fs.existsSync(row.repo)) return false;
  return branchState(git, row.repo, row.branch) === "absent";
}
