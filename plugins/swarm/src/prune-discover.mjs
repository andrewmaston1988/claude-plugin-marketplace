// What a finished run still holds on disk: its tree records, its scratch dir, git's
// registrations and its own branches. Split out of prune.mjs, which measures and
// destroys what this finds. Every name is re-exported from prune.mjs, so the public
// surface and every existing call site stay unchanged.
import { basename, dirname, join, resolve } from "node:path";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { getConfig, swarmHome } from "./config.mjs";
import { dirnameSpelled, isUnderRoot, normalizeForCompare, resolveSpelled } from "./roots.mjs";
import {
  legacyTreeDirs, listTreeRecords, runDirEmpty, runOfTree, runScopeKey, treeDirFor,
  readRoots, legacyTreeRoots, treeRootsFor, treeRootFor,
} from "./worktree.mjs";
import { swapAnchor } from "./results.mjs";

// The config the tree root is read from. A caller that already holds one passes it; the
// CLI's prune path does not, and a hardcoded default here would go blind the moment an
// operator points `treeRoot` at another drive. A malformed config degrades to the default
// rather than failing a read-only listing.
export function treeCfg(cfg) {
  if (cfg) return cfg;
  try { return getConfig(); } catch { return null; }
}

// ---- The cutover roots -------------------------------------------------------
// worktree.mjs decides the two results roots and the tree-root union once; every
// reader below goes through it rather than spelling either root itself.
function uniqueRoots(paths) {
  const out = [];
  for (const p of paths) {
    if (!p) continue;
    const r = resolve(p);
    if (!out.some((q) => normalizeForCompare(q) === normalizeForCompare(r))) out.push(r);
  }
  return out;
}

// Every results root that exists, decided once in worktree.mjs.
const readRootList = (home = swarmHome()) => readRoots(home);

// The unfiltered legacy tree-root definitions (the legacy root plus any
// SWARM_LEGACY_TREE_ROOTS array), decided once in worktree.mjs.
const legacyTreeRootList = (cfg, { env = process.env } = {}) => legacyTreeRoots(cfg, { env });

// The filtered root list every reader iterates: the configured root, the legacy root,
// and any root the host passed explicitly — only the ones that exist.
export function treeRoots(cfg, { env = process.env } = {}) {
  return uniqueRoots(treeRootsFor(cfg, { env }));
}

const treeDirRootFor = (cfg, env) => treeRootFor(cfg, { env });

// The other spelling of a run dir (output <-> runs), only when it carries a recognised
// Swarm anchor. A repository-local runs/ path is never swapped.
const swappedAnchor = (p, { home = swarmHome() } = {}) => swapAnchor(p, { home });

// The dir a run's trees live in — <treeRoot>/<encoded-project>/<run>. Asked of the
// resolver rather than spelled again: `\0` is a name no filesystem accepts and no record
// can carry, so treeDirFor takes its formula branch and the one path rule stays in
// worktree.mjs.
const NO_TREE_NAME = "\u0000";

// The FORMULA scratch dir under one tree root — <root>/<project>/<run> — regardless of
// any per-tree record. Discovery scans every root's formula dir; a record must not be
// able to short-circuit the scan of the root it does not name.
export function scratchDirFor(resultsDir, root) {
  return resolve(dirname(treeDirFor(resultsDir, NO_TREE_NAME, { treeRoot: root })));
}

export function runScratchDir(resultsDir, cfg) {
  return resolve(dirname(treeDirFor(resultsDir, NO_TREE_NAME, cfg)));
}

// Whether `resultsDir` is the only existing run with its <project>/<run> tail. A side
// that is empty or an unstarted skeleton holds no history and does not compete; a live
// claim (the injected classifier says not-a-skeleton) does, so the tail stays shared.
export function sharedRunTail(resultsDir, { home = swarmHome(), heartbeatMs, isSkeleton } = {}) {
  const dir = resolve(resultsDir);
  const project = basename(dirname(dir));
  const run = basename(dir);
  const others = [];
  for (const root of readRootList(home)) {
    const side = resolve(root, project, run);
    if (normalizeForCompare(side) === normalizeForCompare(dir)) continue;
    if (!existsSync(side)) continue;
    if (runDirEmpty(side, { heartbeatMs, isSkeleton })) continue;
    others.push(side);
  }
  return { shared: others.length > 0, others };
}

// What a run's own trees/ directory records. One read per run per pass: ownership asks
// about every tree of that run, and re-reading the whole store each time is quadratic.
function recordsFor(resultsDir, memo, fs) {
  if (!memo) return listTreeRecords(resultsDir, { fs });
  const key = normalizeForCompare(resultsDir);
  if (!memo.has(key)) memo.set(key, listTreeRecords(resultsDir, { fs }));
  return memo.get(key);
}

function namedByARecord(resultsDir, path, memo, fs) {
  return recordsFor(resultsDir, memo, fs).some((rec) =>
    rec?.path && normalizeForCompare(rec.path) === normalizeForCompare(path));
}

// One physical tree has one owner or none. A tree belongs to `resultsDir` when it sits
// inside the run dir (the pre-upgrade wt-* layout), when the run's own record names it,
// or when no other existing results root holds the same <project>/<run> tail. A tail
// shared with a live or non-empty sibling is ambiguous — null — because the same formula
// path would otherwise be claimed by two runs. `recordMemo` is one pass's record cache.
export function ownerOf(resultsDir, path, { home = swarmHome(), heartbeatMs, isSkeleton, recordMemo, freshSiblings = false, fs } = {}) {
  if (!resultsDir || !path) return null;
  const dir = resolveSpelled(resultsDir);
  const p = resolveSpelled(path);
  if (isUnderRoot(p, dir)) return dir;
  const shared = sharedRunTail(dir, { home, heartbeatMs, isSkeleton });
  const recorded = namedByARecord(dir, p, recordMemo, fs);
  if (recorded) {
    // Two runs' records naming one path are ambiguous the same way a recordless one is.
    const siblingMemo = freshSiblings ? null : recordMemo;
    if (shared.shared && shared.others.some((other) => namedByARecord(other, p, siblingMemo, fs))) return null;
    return dir;
  }
  return shared.shared ? null : dir;
}

// Every tree a run still holds on disk: the ones its own per-tree records name, whatever
// sits in the formula scratch dir of EVERY tree root (the old <home>/worktrees included),
// and the pre-upgrade <run>/wt-* trees. `within` is the mover's old-root inventory; every
// candidate carries the same ownership verdict prune's executor gates on.
export function heldTrees(resultsDir, { cfg, within, home = swarmHome(), heartbeatMs, isSkeleton, recordMemo = new Map(), fs } = {}) {
  const dir = resolveSpelled(resultsDir);
  const byPath = new Map();
  const add = (path, name, extra = {}) => {
    if (!path) return;
    const p = resolveSpelled(path);
    if (!byPath.has(p)) byPath.set(p, { name: name ?? null, path: p, branch: null, repo: null, ...extra });
  };
  for (const rec of recordsFor(dir, recordMemo, fs)) add(rec.path, rec.name, { branch: rec.branch ?? null, repo: rec.repo ?? null });
  // The scratch dir holds nothing but trees, so no name filter applies there.
  for (const root of treeRoots(treeCfg(cfg))) {
    for (const p of subdirs(scratchDirFor(dir, root))) add(p, null);
  }
  for (const t of legacyTreeDirs(dir)) add(t.path, t.name);
  // A record or a stray dir naming a tree that is already gone is not a tree to report.
  return [...byPath.values()]
    .filter((t) => existsSync(t.path))
    .filter((t) => !within || isUnderRoot(t.path, dir) || within.some((root) => isUnderRoot(t.path, root)))
    .map((t) => ({ ...t, owner: ownerOf(dir, t.path, { home, heartbeatMs, isSkeleton, recordMemo }) }));
}

function subdirs(dir) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isDirectory()).map((e) => join(dir, e.name));
}

// The one parser for `git worktree list --porcelain` — `head` is what a missing detached
// tree has left to measure, and `lock` is why the tree is locked (null when it is not;
// "" for a lock git was given no reason for). Null when git cannot answer, which is not
// the same as "no tree is locked". A `memo` shares one listing across a single pass.
export function worktreeList(git, repo, memo = null) {
  const key = normalizeForCompare(repo);
  if (memo?.has(key)) return memo.get(key);
  const r = git(["worktree", "list", "--porcelain"], repo);
  let rows = null;
  if (r.status === 0) {
    rows = [];
    let cur = null;
    for (const line of r.stdout.split("\n")) {
      if (line.startsWith("worktree ")) {
        if (cur) rows.push(cur);
        cur = { path: resolve(line.slice("worktree ".length).trim()), branch: null, head: null, lock: null };
      } else if (cur && line.startsWith("branch ")) {
        cur.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      } else if (cur && line.startsWith("HEAD ")) {
        cur.head = line.slice("HEAD ".length).trim();
      } else if (cur && line.startsWith("locked")) {
        cur.lock = line.slice("locked".length).trim();
      }
    }
    if (cur) rows.push(cur);
  }
  memo?.set(key, rows);
  return rows;
}

// The trees git still has registered for THIS run. Ownership is the resolver's own inverse,
// not a prefix test: a tree lives under <treeRoot>/<project>/<run> now, so "starts with
// resultsDir" stopped matching the moment creation moved — and would meanwhile sweep a
// sibling run's tree into this run's prune.
export function registeredForRun(git, repo, resultsDir, { cfg, memo = null } = {}) {
  const rows = worktreeList(git, repo, memo);
  if (!rows) return [];
  const dir = resolve(resultsDir);
  const runsRoot = dirname(dirname(dir));
  const key = (p) => normalizeForCompare(p);
  const want = key(dir);
  // One registration maps back through each tree root in turn: a pre-upgrade tree under
  // <home>/worktrees only matches when runOfTree is told THAT root, because the caller's
  // configured root is the new one after the flip. The DEFINITIONS are tried even when
  // the root no longer exists on disk: a stale record's path still has to map back to its
  // run, and `runOfTree`'s under-the-root branch is what makes the tail exact.
  const config = treeCfg(cfg);
  const roots = uniqueRoots([treeDirRootFor(config, process.env), ...legacyTreeRootList(config), ...treeRoots(config)]);
  return rows.filter((row) => roots.some((root) =>
    key(runOfTree(row.path, { treeRoot: root }, { runsRoot })) === want));
}

// A worktree's own `.git` file names its repo's common dir — no need for the
// run record to carry `repo` at all, so long as at least one kept tree is
// still on disk to ask.
export function repoOfWorktree(spawnSync, worktreePath) {
  const r = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: worktreePath, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  return dirnameSpelled(resolveSpelled(worktreePath, (r.stdout || "").trim()));
}

// Every tree still in the run dir, asked for its repo — the summary may have recorded
// none, and the manifest's cwd may be a worktree long since removed. Scans the run dir
// (the pre-upgrade <run>/wt-* layout) and the scratch dir of every tree root, never a
// per-tree record (which could short-circuit the scan of the root it does not name). The
// old <home>/worktrees root is the only place a recordless legacy tree remains.
export function reposOfTrees(fs, dir, spawnSync, { cfg } = {}) {
  const out = [];
  const roots = [resolve(dir), ...treeRoots(treeCfg(cfg)).map((root) => scratchDirFor(dir, root))];
  for (const root of [...new Set(roots)]) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(root, e.name);
      if (fs.existsSync(join(p, ".git"))) out.push(repoOfWorktree(spawnSync, p));
    }
  }
  return out;
}

// git resolves a junction or symlink on the way to its toplevel; a recorded path keeps the
// spelling swarm created it under. A path that no longer exists keeps its own spelling.
export function canonicalPath(path) {
  try { return realpathSync.native(path); } catch { return path; }
}

// Whether a directory is its own worktree root. Git prints its toplevel with forward
// slashes, the filesystem's case and any junction resolved, while a recorded path carries
// the spelling swarm derived — so both sides are canonicalised, then compared through the
// one path normaliser. "unlinked" needs git to have ANSWERED with a different directory;
// a git that cannot answer is "unknown" and its row fails closed in the ordinary measurement.
export function worktreeLink(git, path, memo = null) {
  const key = normalizeForCompare(path);
  if (memo?.has(key)) return memo.get(key);
  const top = git(["rev-parse", "--show-toplevel"], path);
  const verdict = top.status !== 0 || !top.stdout
    ? "unknown"
    : normalizeForCompare(canonicalPath(top.stdout)) === normalizeForCompare(canonicalPath(path)) ? "linked" : "unlinked";
  memo?.set(key, verdict);
  return verdict;
}

export const isWorktreeRoot = (git, path, memo = null) => worktreeLink(git, path, memo) === "linked";
export const isUnlinked = (git, path, memo = null) => worktreeLink(git, path, memo) === "unlinked";

// How many entries a leftover directory holds. `Infinity` when it cannot be read: an
// unreadable directory is never "empty", so it is never removed.
export function entryCount(fs, path) {
  try { return fs.readdirSync(path).length; } catch { return Infinity; }
}

// The repo a row belongs to, taken from the run's OWN records — never from git walking up
// out of the row's directory, which lands on whichever repo happens to enclose it (in the
// field, the repo that tracks ~/.swarm). The per-tree record names where the tree was cut
// from; bases.json maps every repo the run dispatched into to its pinned commit.
export function repoFromRecords(resultsDir, name, fs, memo = null) {
  if (name) {
    const rec = recordsFor(resultsDir, memo).find((r) => r.name === name);
    if (rec?.repo) return resolveSpelled(rec.repo);
  }
  try {
    const bases = JSON.parse(fs.readFileSync(join(resolve(resultsDir), "bases.json"), "utf8"));
    const repos = Object.keys(bases || {}).filter((p) => typeof p === "string" && p);
    // Several repos and no record naming this tree: nothing singles one out.
    if (repos.length === 1) return resolveSpelled(repos[0]);
  } catch { /* no bases record: the run left no way to name a repo */ }
  return null;
}

// A tree found by scanning carries no repo or branch of its own: ask the tree. Null when
// git cannot answer, which is how a stray directory is told apart from a real worktree — a
// row prune cannot resolve is not one it may destroy. A directory that is no longer a
// worktree root is classified by the caller and never measured by walking up out of it.
export function treeFacts(git, path, memo = null) {
  if (!isWorktreeRoot(git, path, memo)) return null;
  const common = git(["rev-parse", "--git-common-dir"], path);
  if (common.status !== 0 || !common.stdout) return null;
  const head = git(["rev-parse", "--abbrev-ref", "HEAD"], path);
  const branch = head.status === 0 && head.stdout && head.stdout !== "HEAD" ? head.stdout : null;
  return { repo: dirnameSpelled(resolveSpelled(path, common.stdout)), branch };
}

// Every lane a run still holds: its summary's own list, its per-tree records and scratch
// dir, git's registrations, and the run's own branches no tree holds. Lazy, so a caller
// with a spent deadline stops without paying for the rest. `orphan` marks a lane the
// summary named whose tree is gone — a record can still name it, prune has no row to
// destroy. prune and the port nudge ask this one generator, so the two can never disagree
// about which lanes a run holds.
export function* discoveredLanes(run, git, fs, { cfg, home = swarmHome(), heartbeatMs, isSkeleton } = {}) {
  const prefix = cfg?.worktreeBranchPrefix || "swarm/";
  const trees = new Set();
  const lanes = new Set();
  // One verdict per directory for this pass: discovery and the facts probe ask the same
  // tree, and the answer cannot change mid-pass.
  const linkMemo = new Map();
  // One listing per repo for this pass, shared by the registered-tree scan and the
  // held-branch set below — both ask git the same question about the same repo.
  const listMemo = new Map();
  // One read of each run's tree store for this pass: ownership and repo lookup ask about
  // every tree, and re-reading the whole store per tree is quadratic.
  const recordMemo = new Map();
  const laneKey = (repo, branch) => `${normalizeForCompare(repo)}\n${branch}`;
  const freshTree = (path) => {
    const key = normalizeForCompare(path);
    if (trees.has(key)) return false;
    trees.add(key);
    return true;
  };
  // Ownership is resolved per candidate, from the path, the run's own records and the
  // shared-tail rule — independently of which source found it — so no source order can
  // drop the verdict when freshTree dedupes a later copy.
  const ownerFor = (path) => (run.resultsDir
    ? ownerOf(run.resultsDir, path, { home, heartbeatMs, isSkeleton, recordMemo })
    : null);
  // A refusal has to name the other run dir as well as ours; only an ownerless candidate
  // pays for the lookup, and the verdict it repeats is the one ownerOf just made.
  const sharedWithFor = (path, owner) => {
    if (owner !== null || !path || !run.resultsDir) return null;
    const { others } = sharedRunTail(run.resultsDir, { home, heartbeatMs, isSkeleton });
    return others.length ? others : null;
  };
  // An orphan names no tree, so it does not claim its branch: the run-scope scan still
  // has to find that branch and yield it as a row of its own.
  const lane = (over) => {
    if (!over.orphan && over.repo && over.branch) lanes.add(laneKey(over.repo, over.branch));
    return { path: null, branch: null, repo: null, missing: false, head: null, orphan: false, owner: null, ...over };
  };
  // The run's own records name a tree's repo; a single dispatched-into repo is the only answer left.
  const repoFor = (repo, name) =>
    repo ?? repoFromRecords(run.resultsDir, name, fs, recordMemo)
      ?? (run.repos?.length === 1 ? resolveSpelled(run.repos[0]) : null);
  // On disk but not its own toplevel: it lost its `.git` link; `entries` gates clearing it.
  const unlinkedLane = (path, branch, repo, owner, sharedWith = null) =>
    lane({ path, branch, repo, unlinked: true, entries: entryCount(fs, path), owner, ...(sharedWith && { sharedWith }) });
  // A row whose repo is gone is measured as unmeasurable whatever its directory is, so it
  // is never worth a git call — and a git call against a missing repo is exactly what the
  // caller promised not to make.
  const worthProbing = (repo) => !repo || fs.existsSync(repo);
  // summary.json's own list is what the run reported, not proof of what EXISTS.
  for (const wt of run.worktreesKept || []) {
    const onDisk = fs.existsSync(wt.path);
    const owner = ownerFor(wt.path);
    const sharedWith = sharedWithFor(wt.path, owner);
    if (onDisk && !freshTree(wt.path)) continue;
    if (onDisk && worthProbing(wt.repo) && isUnlinked(git, wt.path, linkMemo)) {
      yield unlinkedLane(wt.path, wt.branch ?? null, repoFor(wt.repo, wt.name), owner, sharedWith);
      continue;
    }
    yield lane({ path: onDisk ? wt.path : null, branch: wt.branch ?? null, repo: wt.repo ?? null, orphan: !onDisk, owner, ...(sharedWith && { sharedWith }) });
  }
  // Everything else on disk that belongs to the run, wherever the resolver put it. Each
  // candidate already carries the same ownership verdict heldTrees was given.
  if (run.resultsDir) {
    for (const t of heldTrees(run.resultsDir, { cfg, home, heartbeatMs, isSkeleton, recordMemo })) {
      if (!fs.existsSync(t.path) || !freshTree(t.path)) continue;
      const sharedWith = sharedWithFor(t.path, t.owner);
      if (worthProbing(t.repo) && isUnlinked(git, t.path, linkMemo)) {
        yield unlinkedLane(t.path, t.branch ?? null, repoFor(t.repo, t.name ?? basename(t.path)), t.owner, sharedWith);
        continue;
      }
      const facts = t.repo && t.branch ? t : treeFacts(git, t.path, linkMemo);
      if (!facts?.repo) continue; // not a worktree git can speak for — never a row to destroy
      yield lane({ path: t.path, branch: t.branch ?? facts.branch ?? null, repo: facts.repo, owner: t.owner, ...(sharedWith && { sharedWith }) });
    }
  }
  for (const repo of run.repos || []) {
    if (!fs.existsSync(repo)) continue;
    for (const reg of registeredForRun(git, repo, run.resultsDir, { cfg, memo: listMemo })) {
      // A registration proves where a tree is, never who owns it: the same formula path
      // is computed by a same-name run under the other results root. Resolved before the
      // dedupe so this source can never be the copy that reaches plan without a verdict.
      const owner = ownerFor(reg.path);
      const sharedWith = sharedWithFor(reg.path, owner);
      if (!freshTree(reg.path)) continue;
      // Registered but gone from disk: a missing directory holds no uncommitted work,
      // and its registration must go before `branch -D` can take the branch.
      if (!fs.existsSync(reg.path)) {
        yield lane({ path: reg.path, branch: reg.branch, repo, missing: true, head: reg.head, owner, ...(sharedWith && { sharedWith }) });
        continue;
      }
      if (isUnlinked(git, reg.path, linkMemo)) {
        yield unlinkedLane(reg.path, reg.branch, repo, owner, sharedWith);
        continue;
      }
      yield lane({ path: reg.path, branch: reg.branch, repo, head: reg.head, owner, ...(sharedWith && { sharedWith }) });
    }
  }
  // The run's OWN branches, whether or not a tree still holds one. An explicitly named
  // `branch` has no scope key and is never found here: its name can be any branch at all.
  // A branch cut before the move sits under the scope key of the OTHER spelling of the
  // run dir; that scope belongs to this run only while no live or non-empty run occupies
  // the other spelling — otherwise that sibling owns it and the row is ambiguous.
  if (run.resultsDir) {
    const dir = resolveSpelled(run.resultsDir);
    const otherDir = swappedAnchor(dir, { home });
    const other = normalizeForCompare(otherDir) !== normalizeForCompare(dir) ? resolveSpelled(otherDir) : null;
    // The sibling at the other spelling owns that scope only when it holds real history:
    // absent, empty and unstarted-skeleton sides all leave the scope to this run.
    const siblingOwns = Boolean(other && existsSync(other) && !runDirEmpty(other, { heartbeatMs, isSkeleton }));
    const scopes = [
      { scope: `refs/heads/${prefix}${runScopeKey(dir)}/`, owner: dir, sharedWith: null },
      ...(other
        ? [{ scope: `refs/heads/${prefix}${runScopeKey(other)}/`, owner: siblingOwns ? null : dir, sharedWith: siblingOwns ? [other] : null }]
        : []),
    ];
    for (const { scope, owner, sharedWith } of scopes) {
      for (const repo of run.repos || []) {
        if (!fs.existsSync(repo)) continue;
        const listed = git(["for-each-ref", "--format=%(refname:short)", scope], repo);
        if (listed.status !== 0) continue;
        // A branch a tree holds is either already a tree lane or checked out somewhere
        // prune does not own; `branch -D` would refuse it either way.
        const held = new Set((worktreeList(git, repo, listMemo) || []).map((t) => t.branch).filter(Boolean));
        for (const branch of listed.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
          if (held.has(branch) || lanes.has(laneKey(repo, branch))) continue;
          yield lane({ branch, repo, owner, ...(sharedWith && { sharedWith }) });
        }
      }
    }
  }
}
