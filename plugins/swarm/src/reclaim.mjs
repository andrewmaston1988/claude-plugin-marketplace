// Build output kept for nothing: a tree a run keeps holds unlanded work, and its ignored
// build dirs are the bulk of the bytes and none of that work. This module removes the dirs
// named in `reclaimDirs` from one tree, and only those: git's own ignored listing decides
// what is a candidate, so a tracked `target/` (or one holding a tracked file) is never lost.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path, { posix } from "node:path";
import { dirSize, makeGit, worktreeLink } from "./prune.mjs";
import { isDistroPath } from "./prune-wsl.mjs";
import { listTreeRecords } from "./worktree.mjs";
import { sweepDeadTreeRecords } from "./worktree-record.mjs";

const EMPTY = () => ({ removed: [], bytes: 0 });

// Git lists an ignored dir it can collapse as `<path>/`, and never lists anything inside
// that dir. A dir holding a tracked file is not collapsed — its ignored files come one by
// one with no trailing `/` — so matching a trailing-slash entry by exact basename cannot
// reach tracked content. Parent dirs such as `pkg/` are listed beside `pkg/a/node_modules/`,
// which is why the match is the basename, never a prefix or a contains.
export function reclaimTree(treePath, names, { _git = makeGit(spawnSync), _fs = fs } = {}) {
  if (!Array.isArray(names) || names.length === 0) return EMPTY();
  if (!treePath || !_fs.existsSync(treePath)) return EMPTY();
  // A tree that lost its `.git` link makes git answer from the repo enclosing it — in the
  // field, the repo tracking ~/.swarm — and that repo's dirs are not this tree's to lose.
  if (worktreeLink(_git, treePath) !== "linked") return { ...EMPTY(), skipped: "not a worktree root" };

  const listing = _git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], treePath);
  if (listing.status !== 0) {
    throw new Error(`could not list ignored paths in ${treePath}: ${listing.stderr || `git exited ${listing.status}`}`);
  }

  // A distro tree's path is POSIX and must stay POSIX: the host's own `path` module would
  // respell `/home/ubuntu/tree` as `C:\home\ubuntu\tree`, and the routed `du`/`rm` would then
  // act on a path the distro has never heard of. Host paths keep the host's spelling.
  const P = isDistroPath(treePath) ? posix : path;
  const root = P.resolve(treePath);
  const removed = [];
  for (const entry of listing.stdout.split("\0")) {
    // Only a collapsed directory entry is a candidate; a symlink is listed as a file.
    if (!entry.endsWith("/")) continue;
    const rel = entry.slice(0, -1);
    const basename = rel.split("/").pop();
    if (!names.includes(basename)) continue;
    const full = P.resolve(root, rel);
    // A listing naming something outside the tree is never acted on. Real git cannot emit
    // one; the guard is the boundary that holds if the runner is ever not real git.
    const within = P.relative(root, full);
    if (!within || P.isAbsolute(within) || within === ".." || within.startsWith(`..${P.sep}`)) continue;
    const bytes = dirSize(_fs, full);
    // A link is removed, never followed: rmSync unlinks the entry itself. maxRetries covers
    // a Windows EBUSY/EPERM from an antivirus or indexer handle on the way out.
    _fs.rmSync(full, { recursive: true, force: true, maxRetries: 3 });
    removed.push({ path: full, bytes });
  }
  // A routed fs answers null when the distro's `du` fails. The dir is still removed, but
  // summing that null as zero would report a measured "freed 0 B" for bytes nobody
  // measured: one unknown keeps the whole total unknown, the same `bytes: null` the prune
  // rows use for an unmeasured tree.
  const unmeasured = removed.some((entry) => typeof entry.bytes !== "number");
  return { removed, bytes: unmeasured ? null : removed.reduce((sum, entry) => sum + entry.bytes, 0) };
}

// Every tree the run recorded that still exists. Per-tree catch: one unreadable tree is a
// `reclaim-failed` row, never a run whose other trees keep their build dirs.
export function reclaimRunTrees(resultsDir, cfg, deps = {}) {
  const names = cfg?.reclaimDirs ?? [];
  if (names.length === 0) return [];
  const fsImpl = deps._fs ?? fs;
  const out = [];
  for (const record of listTreeRecords(resultsDir)) {
    if (!record.path || !fsImpl.existsSync(record.path)) continue;
    try {
      const result = reclaimTree(record.path, names, deps);
      out.push({ name: record.name ?? null, path: record.path, removed: result.removed, bytes: result.bytes });
    } catch (e) {
      out.push({ name: record.name ?? null, path: record.path, error: String(e?.message ?? e) });
    }
  }
  return out;
}

// Run end, both storage cleanups: reclaim every recorded tree's build dirs (unless `skipReclaim`),
// then retry tree-record drops collect() deferred on a busy fence and return any still stranded.
// Every failure is a log row, never a thrown run.
export function runEndCleanup(resultsDir, cfg, { _reclaim = reclaimRunTrees, sweepRecords = sweepDeadTreeRecords, skipReclaim = false, log }) {
  if (!skipReclaim) {
    try {
      for (const tree of _reclaim(resultsDir, cfg)) {
        if (tree.error) {
          log({ ts: new Date().toISOString(), event: "reclaim-failed", name: tree.name, path: tree.path, reason: tree.error });
        } else if (tree.removed.length) {
          log({ ts: new Date().toISOString(), event: "reclaimed", name: tree.name, path: tree.path, bytes: tree.bytes, removed: tree.removed.map((entry) => entry.path) });
        }
      }
    } catch (err) {
      try { log({ ts: new Date().toISOString(), event: "reclaim-failed", reason: String(err?.message ?? err) }); } catch { /* log unwritable */ }
    }
  }
  let stranded = [];
  let sweepFailed = false;
  try { stranded = sweepRecords(resultsDir, { log }) ?? []; } catch (err) {
    sweepFailed = true;
    try { log({ ts: new Date().toISOString(), event: "record-cleanup-failed", reason: String(err?.message ?? err) }); } catch { /* log unwritable */ }
  }
  return { stranded, sweepFailed };
}
