import { existsSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { unlandedCount, isSwarmRef, defaultCommits } from "./landed.mjs";
import { takenKey, takenVerdict } from "./taken.mjs";
import { normalizeForCompare } from "./roots.mjs";
import { discoveredLanes, isWorktreeRoot, repoFromRecords, repoOfWorktree, reposOfTrees } from "./prune-discover.mjs";
import { branchState } from "./prune-execute.mjs";
import { runLiveness } from "./runlog.mjs";
import { dirSize, wslDeps } from "./prune-wsl.mjs";

// runLiveness reads "no run.log, no summary, no heartbeat" as a live run with nothing written
// yet — for prune that is a typo'd path, not something to refuse as live.
export function pruneRefusal(dir, cfg) {
  if (!existsSync(join(dir, "run.log"))) return `swarm: no run at ${dir} (no run.log)`;
  const live = runLiveness(dir, { heartbeatMs: Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000) });
  if (live.finishedMs == null && live.stoppedMs == null && live.abortedMs == null) return `swarm: ${dir} live — swarm stop it first`;
  return null;
}

// Discovery moved to prune-discover.mjs; re-exported so every existing import of these
// names from prune.mjs keeps working.
export {
  discoveredLanes, entryCount, heldTrees, isUnlinked, isWorktreeRoot, ownerOf, registeredForRun,
  repoFromRecords, repoOfWorktree, reposOfTrees, runScratchDir, sharedRunTail, treeCfg, treeFacts, treeRoots,
  worktreeLink, worktreeList,
} from "./prune-discover.mjs";

// Byte measurement moved to prune-wsl.mjs with the routed filesystem it answers:
// re-exported so every existing import of `dirSize` keeps working.
export { dirSize } from "./prune-wsl.mjs";

// The repo a kept tree belongs to. `repoOfWorktree` asks git INSIDE the directory, and a
// tree that lost its `.git` link makes that walk up to whichever repo encloses it — in the
// field the repo that tracks ~/.swarm, whose files then read as the row's own work. Only a
// confirmed worktree root may answer; anything else comes from the run's own records.
function repoForKeptTree(git, spawnSync, resultsDir, wt, fs) {
  if (wt.path && isWorktreeRoot(git, wt.path)) return repoOfWorktree(spawnSync, wt.path);
  return repoFromRecords(resultsDir, wt.name ?? basename(wt.path ?? ""), fs);
}

// `input` feeds a path list on stdin. WSL sets the repo directory via `git -C`.
export function makeGit(spawnSync) {
  return (args, cwd, { input } = {}) => {
    const [command, ...argv] = args[0] === "wsl.exe" ? args : ["git", ...args];
    const r = spawnSync(command, argv, { cwd: command === "git" ? cwd : undefined, encoding: "utf8", windowsHide: true, timeout: 60000, input });
    return { status: r.status, stdout: (r.stdout || "").trim(), stderr: (r.stderr || "").trim() };
  };
}

// Every cwd the manifest named, not just the top-level one — a manifest may place
// tasks in different repos, and once every kept worktree is gone manifest.json's
// cwd (the invoking process's cwd at dispatch) is the only surviving record of them.
export function reposFromManifest(fs, dir) {
  try {
    const m = JSON.parse(fs.readFileSync(join(dir, "manifest.json"), "utf8"));
    const cwds = [m.cwd, ...(Array.isArray(m.tasks) ? m.tasks.map((t) => t?.cwd) : [])];
    return cwds.filter((c) => typeof c === "string" && c);
  } catch {
    return [];
  }
}

// One builder for the `run` object `plan()` measures, shared by the CLI and the port nudge
// so the two can never disagree about which trees a run holds. The missing-run and liveness
// checks stay with each caller: the CLI has messages for them, the nudge only builds
// finished runs. Returns `{ run, summary, hadSummary }`, or `{ error }` when the run names
// no repo or its summary will not parse.
export function runForPrune(dir, { fs, spawnSync, cfg } = {}) {
  const target = resolve(dir);
  const summaryFile = join(target, "summary.json");
  const hadSummary = fs.existsSync(summaryFile);
  let summary = null;
  if (hadSummary) {
    try { summary = JSON.parse(fs.readFileSync(summaryFile, "utf8")); }
    catch (e) { return { error: `could not read ${summaryFile}: ${e.message}` }; }
  }
  const worktreesKept = Array.isArray(summary?.worktreesKept) ? summary.worktreesKept : [];
  // Resolve each tree's own repo: one scalar attributed a second repo's tree to the
  // first and `git worktree remove` then silently failed against the wrong cwd.
  const git = makeGit(spawnSync);
  const keptWithRepo = worktreesKept.map((wt) => ({ ...wt, repo: wt.repo || repoForKeptTree(git, spawnSync, target, wt, fs) }));
  const repos = [...new Set([...keptWithRepo.map((wt) => wt.repo), ...reposFromManifest(fs, target), ...reposOfTrees(fs, target, spawnSync, { cfg })].filter(Boolean))];
  if (!repos.length) {
    return { error: `could not resolve the repo for ${target} — no kept worktree survives and manifest.json has no cwd.` };
  }
  return { run: { live: false, repos, resultsDir: target, worktreesKept: keptWithRepo }, summary, hadSummary };
}

// The HEAD of the checkout `prune` was invoked from, as an extra landing base. Only a
// checkout that belongs to one of the run's repos and sits on a named branch outside
// the swarm prefix qualifies: a leaf worktree's own HEAD is a swarm branch, and
// absorbing against it would free the very branch being decided.
export function checkoutBase(git, path, repos, prefix) {
  const common = git(["rev-parse", "--git-common-dir"], path);
  if (common.status !== 0 || !common.stdout) return null;
  const repo = dirname(resolve(path, common.stdout));
  const same = (r) => typeof r === "string" && normalizeForCompare(r) === normalizeForCompare(repo);
  if (!repos.some(same)) return null;
  const head = git(["symbolic-ref", "-q", "HEAD"], path);
  if (head.status !== 0 || !head.stdout || isSwarmRef(head.stdout, prefix)) return null;
  const sha = git(["rev-parse", "HEAD"], path);
  if (sha.status !== 0 || !sha.stdout) return null;
  return sha.stdout;
}

// `run`: { live, repos: [string], resultsDir, worktreesKept: [{ branch, path, repo }] }.
// A run may span several repos, so every kept tree carries its OWN repo and `repos`
// is the set to sweep for orphans the summary never recorded — never one scalar,
// which attributed every tree to whichever repo resolved first.
// `live` short-circuits before any git/fs call — a live run is never inspected,
// only refused, so the cost of asking must be zero.
// `deadline` (epoch ms, Infinity for none) and `stopAtBlocker` exist to bound a caller
// that only needs a verdict, not a full report: a stopped plan returns `stopped: true`
// and must be read as unmeasured, never as an empty or partial result.
// `taken` (a `readTaken` map, or null) settles a lane whose commits were ported into a
// feature branch that has since landed: content checks cannot see that, the recorded proof
// can. Consulted only where the content checks already said unlanded, so a clean row costs
// no extra git call.
export function plan(run, git, fs, { cfg, extraBases, measureBytes, stopAtBlocker, deadline, taken, home, heartbeatMs, isSkeleton, measureWsl = true } = {}) {
  if (!Array.isArray(extraBases)) throw new TypeError("plan requires an extraBases array");
  if (typeof measureBytes !== "boolean") throw new TypeError("plan requires measureBytes");
  if (typeof stopAtBlocker !== "boolean") throw new TypeError("plan requires stopAtBlocker");
  if (typeof deadline !== "number") throw new TypeError("plan requires a deadline");
  if (!(taken instanceof Map) && taken !== null) throw new TypeError("plan requires a taken map or null");
  if (run.live) return { live: true };
  if (measureWsl && run.resultsDir) ({ git, fs } = wslDeps(run.resultsDir, git, fs, cfg));
  const prefix = cfg?.worktreeBranchPrefix || "swarm/";
  const rows = [];
  const seen = new Set();
  const seenBranches = new Set();
  let stopped = false;
  // A row's clock and stop budget belong to the caller, not to the shape of the row:
  // a branch-only row must honour exactly what a tree row does.
  const beginRow = () => {
    if (stopped) return false;
    if (Date.now() >= deadline) { stopped = true; return false; }
    return true;
  };
  const runName = taken && run.resultsDir ? basename(resolve(run.resultsDir)) : null;
  // The default branch is invariant per repo and a multi-lane run asks once per taken row.
  const defaultBases = new Map();
  const basesFor = (repo) => {
    const key = normalizeForCompare(repo);
    if (!defaultBases.has(key)) defaultBases.set(key, defaultCommits(repo, git));
    return defaultBases.get(key);
  };
  const applyTaken = (row) => {
    if (!runName || !row.branch || !(row.unlanded > 0)) return row;
    const record = taken.get(takenKey({ run: runName, repo: row.repo, branch: row.branch }));
    if (!record) return row;
    const tip = git(["rev-parse", "--verify", `${row.branch}^{commit}`], row.repo);
    const laneTip = tip.status === 0 && tip.stdout ? tip.stdout : null;
    const verdict = takenVerdict({ record, laneTip, repo: row.repo, gitRunner: git, bases: basesFor(row.repo) });
    // `taken` rides on a kept row too: the CLI prints why it could not be proved.
    return { ...row, ...(verdict.landed && { unlanded: 0 }), taken: verdict.reason };
  };
  const finishRow = (row) => {
    const measured = applyTaken(row);
    rows.push(measured);
    if (stopAtBlocker && blockers([measured]).length) stopped = true;
  };
  // The path is kept AS GIVEN — the injected `fs` keys on it, and a summary's own
  // spelling is what the report prints. Only the dedupe key is normalised, so the three
  // sources agree about a path however each of them spelled it.
  const addRow = (path, branch, repo, { missing = false, head = null, unlinked = false, entries = 0, owner = null, sharedWith = null } = {}) => {
    if (!beginRow()) return;
    const key = normalizeForCompare(path);
    if (seen.has(key)) return;
    seen.add(key);
    // A missing directory holds no bytes to measure, and a held-back leftover is never
    // cleared or reported as freed — walking it would cost one stat per file for a number
    // nothing prints.
    const bytes = measureBytes ? (missing || isHeldBack({ unlinked, entries }) ? 0 : dirSize(fs, path)) : null;
    finishRow(measureRow({
      path, branch, bytes, repo, owner, ...(sharedWith && { sharedWith }),
      ...(missing && { missing: true, ...(head && { head }) }),
      ...(unlinked && { unlinked: true, entries }),
    }, git, fs, prefix, extraBases));
  };
  // Deduped on repo + branch, never on a path: there is none.
  const addBranchRow = (branch, repo, { owner = null, sharedWith = null } = {}) => {
    if (!beginRow()) return;
    const key = `${normalizeForCompare(repo)}\n${branch}`;
    if (seenBranches.has(key)) return;
    seenBranches.add(key);
    finishRow({
      path: null, branch, repo,
      bytes: measureBytes ? 0 : null,
      dirty: 0,
      unlanded: unlandedCount(branch, repo, { prefix, gitRunner: git, extraBases }),
      owner,
      ...(sharedWith && { sharedWith }),
    });
  };

  // Every lane the run still holds, wherever the resolver put it. Both discovery inputs
  // ride through so every path judges a foreign claim against the configured lease.
  for (const found of discoveredLanes(run, git, fs, { cfg, home, heartbeatMs, isSkeleton })) {
    if (stopped) break;
    if (found.path) {
      addRow(found.path, found.branch, found.repo, {
        ...(found.missing && { missing: true, ...(found.head && { head: found.head }) }),
        ...(found.unlinked && { unlinked: true, entries: found.entries }),
        owner: found.owner ?? null,
        ...(found.sharedWith && { sharedWith: found.sharedWith }),
      });
    } else if (!found.orphan && found.branch && found.repo) {
      addBranchRow(found.branch, found.repo, { owner: found.owner ?? null, ...(found.sharedWith && { sharedWith: found.sharedWith }) });
    }
  }

  return stopped ? { rows, stopped: true } : { rows };
}

// Commits a detached tree's HEAD holds that no branch or remote reaches — what
// `worktree remove` unreferences. A killed `worktree add` leaves HEAD detached at a
// commit that IS on a branch (count 0, prunes as before); an agent that kept working
// in that orphaned tree leaves commits behind that are not. `Infinity` when git
// cannot answer, the same fail-closed contract as `unlandedCount`.
function detachedUnlanded(git, path) {
  const r = git(["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes"], path);
  if (r.status !== 0) return Infinity;
  const n = Number.parseInt(r.stdout, 10);
  return Number.isFinite(n) ? n : Infinity;
}

// The same question for a tree whose directory is gone: its porcelain HEAD sha is the
// only handle left, and it is asked in the repo because there is no tree to stand in.
function headUnlanded(git, repo, head) {
  if (!head) return Infinity;
  const r = git(["rev-list", "--count", head, "--not", "--branches", "--remotes"], repo);
  if (r.status !== 0) return Infinity;
  const n = Number.parseInt(r.stdout, 10);
  return Number.isFinite(n) ? n : Infinity;
}

// branchState lives with the executor (prune-execute.mjs); the plan's measurement asks the
// same question through that one helper.

function measureRow(row, git, fs, prefix, extraBases) {
  if (row.unlinked) {
    // Never ask git about this directory: it is not a worktree, and a cwd inside it walks
    // up to whichever repo encloses it. Measure the branch in the repo the run recorded.
    if (!row.repo) return { ...row, unlanded: Infinity, dirty: Infinity };
    const state = row.branch ? branchState(git, row.repo, row.branch) : "none";
    const unlanded = state === "present"
      ? unlandedCount(row.branch, row.repo, { prefix, gitRunner: git, extraBases })
      : state === "unknown" ? Infinity : 0;
    return { ...row, unlanded, dirty: 0 };
  }
  if (!fs.existsSync(row.repo)) return { ...row, unlanded: Infinity, dirty: Infinity };
  if (row.missing) {
    const unlanded = row.branch
      ? unlandedCount(row.branch, row.repo, { prefix, gitRunner: git, extraBases })
      : headUnlanded(git, row.repo, row.head);
    return { ...row, unlanded, dirty: 0 };
  }
  const unlanded = row.branch
    ? unlandedCount(row.branch, row.repo, { prefix, gitRunner: git, extraBases })
    : detachedUnlanded(git, row.path);
  const status = git(["status", "--porcelain", "--untracked-files=all"], row.path);
  const dirty = status.status === 0
    ? status.stdout.split(/\r?\n/).filter(Boolean).length
    : Infinity;
  return { ...row, unlanded, dirty };
}

// An unlinked directory's contents are nobody's to delete: git cannot say what they are, so
// the operator decides. Held back even under --discard-unlanded, and the one spelling of
// that rule — the executor and the CLI both ask this rather than restating the condition.
export function isHeldBack(row) {
  return Boolean(row.unlinked && row.entries > 0);
}

export function blockers(rows) {
  return rows.filter((row) =>
    !Number.isFinite(row.unlanded) || row.unlanded > 0 || !Number.isFinite(row.dirty) || row.dirty > 0
    || isHeldBack(row));
}

// The destructive half — clearing unlinked rows, removing trees and branches, dropping
// their records and the emptied parents — lives in prune-execute.mjs; re-exported so every
// existing import of `execute` from prune.mjs keeps working.
export { execute } from "./prune-execute.mjs";

function gb(bytes) {
  return (bytes / 1024 ** 3).toFixed(2);
}

// The one place the work cells are spelled: the table lays them out and the refusal
// repeats them, so a second copy of these strings in the command layer is how the
// report and the reason it was refused drift apart.
export function workCounts(row) {
  const counts = [];
  if (row.unlanded > 0) counts.push(`${Number.isFinite(row.unlanded) ? row.unlanded : "unmeasurable"} unlanded`);
  if (row.dirty > 0) counts.push(`${Number.isFinite(row.dirty) ? row.dirty : "unmeasurable"} uncommitted`);
  return counts;
}

export function formatPrune(rows, { dryRun = false } = {}) {
  // A worktree whose bytes could not be measured says so; printing 0.00 GB for a populated
  // distro worktree is a claim the report cannot make. A ref holds no tree at all, so a
  // path-less row is a genuine zero even when the caller asked for no measurement.
  const size = (r) => (typeof r.bytes === "number" || r.path == null ? `${gb(r.bytes ?? 0)} GB` : "size unavailable");
  const lines = rows.map((r) => {
    let line = `  ${r.path ?? "(no tree)"}  ${size(r)}  ${r.branch ?? "(detached)"}`;
    for (const cell of workCounts(r)) line += `  ${cell}`;
    return line;
  });
  // Availability is evidence from worktree rows only: a branch-only row carries no tree,
  // so it is neither a measurement nor a failure to measure. Counting its 0.00 GB as
  // measurement would report an unmeasured worktree total as a measured zero.
  const treeRows = rows.filter((r) => r.path != null);
  const measuredTrees = treeRows.filter((r) => typeof r.bytes === "number");
  const total = measuredTrees.reduce((s, r) => s + r.bytes, 0);
  const unmeasured = treeRows.length - measuredTrees.length;
  const trees = treeRows.length;
  const branches = rows.length - trees;
  // A path-less row frees no bytes, so counting it as a worktree would misreport both.
  const treeWord = `${trees} worktree${trees === 1 ? "" : "s"}`;
  const what = branches ? `${treeWord} and ${branches} branch${branches === 1 ? "" : "es"}` : treeWord;
  const verb = dryRun ? "would free" : "freed";
  // Summing only the measured rows is a total of measured bytes, never of everything. With
  // tree rows but no measurement the total is unavailable; with none at all there was
  // nothing to size, and the refs' own 0.00 GB is the true total.
  const amount = !trees
    ? `${gb(0)} GB`
    : measuredTrees.length
      ? `${gb(total)} GB${unmeasured ? " measured" : ""}`
      : "size unavailable";
  lines.push(`${verb} ${amount} across ${what}${unmeasured ? ` (${unmeasured} unmeasured)` : ""}`);
  return lines.join("\n");
}
