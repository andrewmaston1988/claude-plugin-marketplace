// The repos a WSL service request names: the checks each must pass, and the path map that clones or
// uses each one, either fresh for a validate or run, or as a run recorded it for an ask or prune.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { allowedRootsFor, enabledProviderIds } from "../providers.mjs";
import { defaultProviderRegistry } from "../default-providers.mjs";
import { isUnderRoot } from "../roots.mjs";
import { listTreeRecords } from "../worktree.mjs";
import { isWindowsPath } from "./paths.mjs";
import { readWslRecord } from "./push-back.mjs";
import { buildSnapshot, ensureClone, removeSnapshot, syncClone } from "./repos.mjs";

export const SERVICE_DIR = ".swarm-service";

const expandHome = (path) => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

// The roots every enabled provider allows: where a repo, or plugin code, may come from.
export const allowedRoots = (cfg) => enabledProviderIds(cfg, defaultProviderRegistry()).flatMap((id) => allowedRootsFor(cfg, id).roots ?? []);

// Refuses a repo whose head or branch could steer git: input validation at the boundary.
function checkRepoRefs(repos, git) {
  for (const repo of repos) {
    const bad = (why) => new Error(`swarm: refusing ${repo.logical}: ${why}`);
    if (typeof repo.head !== "string" || !/^[0-9a-f]{40}$/.test(repo.head)) throw bad("head is not a 40-character lowercase hex commit id");
    if (repo.branch === null || repo.branch === undefined) continue;
    if (typeof repo.branch !== "string" || repo.branch.startsWith("-")) throw bad("branch is not a plain branch name");
    const r = git(["check-ref-format", "--branch", repo.branch], { cwd: homedir() });
    if (r.error || r.status !== 0) throw bad(`'${repo.branch}' is not a valid branch name`);
  }
}

export function dropSnapshots(entries, onError) {
  for (const entry of entries) {
    if (!entry.snapshot) continue;
    try {
      removeSnapshot(entry.physical, entry.snapshot);
      entry.snapshot = null;
    } catch (e) {
      onError(e);
    }
  }
}

// A retained worktree may still name a snapshot as its repo on a resumed run.
export function retireSnapshots(resultsDir, current, older, onError) {
  const repos = listTreeRecords(resultsDir).map((tree) => tree.repo).filter((repo) => typeof repo === "string");
  for (const entry of older) {
    if (entry.snapshot && repos.some((repo) => isUnderRoot(repo, entry.snapshot))) {
      current.push(entry);
    } else {
      dropSnapshots([entry], onError);
    }
  }
}

// The spelling a repo is keyed by: forward slashes, one separator style, no trailing separator. A dot
// segment is refused rather than resolved, so `C:/code/x/..` cannot name a directory the requester did not.
function logicalRepoPath(logical) {
  if (typeof logical !== "string") throw new Error("swarm: refusing a repo whose logical path is not a string");
  const slashed = logical.replace(/\\/g, "/");
  if (slashed.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new Error(`swarm: refusing ${logical}: its path has a . or .. segment`);
  }
  const normal = (isWindowsPath(slashed) || slashed.startsWith("//") ? win32 : posix).normalize(slashed).replace(/\\/g, "/");
  const trimmed = normal.length > 3 && normal.endsWith("/") ? normal.slice(0, -1) : normal;
  if (["", ".", ".."].includes(basename(trimmed))) throw new Error(`swarm: refusing ${logical}: it has no repo directory name`);
  return trimmed;
}

// A requester on the distro's own filesystem: its logical path is already where this process reads it.
export const isExt4Path = (logical) => logical.startsWith("/") && !logical.startsWith("//") && logical !== "/mnt" && !logical.startsWith("/mnt/");

// A repo used where it stands has the same logical and physical path; it is not a clone of anything.
export const isInPlace = (entry) => entry.physical === entry.logical;

function checkRoots(repos, cfg) {
  const roots = allowedRoots(cfg);
  const outside = repos.filter((repo) => !roots.some((root) => isUnderRoot(repo.logical, root)));
  if (outside.length) {
    throw new Error(
      `swarm: ${outside.map((r) => r.logical).join(", ")} ${outside.length === 1 ? "is" : "are"} not under any allowedRoots entry — ` +
      "add the repo's parent directory to allowedRoots in ~/.swarm/config.json"
    );
  }
}

// Clones, syncs and (for run) snapshots every cloned repo; nothing runs until all have passed the roots check.
// A run's readers in a cloned repo read a snapshot, cut at the repo's head, with the requester's uncommitted
// changes applied when the request carries them; a repo used in place is read as it stands.
export function preparePathMap(req, { settings, cfg, snapshots, toLocal, git, inPlace }) {
  const repos = req.repos.map((repo) => ({
    ...repo, requester: repo.logical, logical: logicalRepoPath(repo.logical),
  }));
  checkRepoRefs(repos, git);
  checkRoots(repos, cfg);
  const cloneRoot = expandHome(settings.cloneRoot);
  const snapshotBase = join(homedir(), SERVICE_DIR, "snapshots", randomUUID().slice(0, 8));
  const entries = [];
  try {
    for (const repo of repos) {
      if (inPlace(repo.logical)) {
        entries.push({ logical: repo.logical, physical: repo.logical, head: repo.head, snapshot: null });
        continue;
      }
      const physical = realpathSync(ensureClone(repo.logical, { cloneRoot, branch: repo.branch ?? undefined, toSource: toLocal, git }));
      syncClone(physical, repo.head);
      const snapshot = snapshots
        ? buildSnapshot(physical, repo.head, repo.snapshot ?? null, join(snapshotBase, basename(physical)), { git })
        : null;
      entries.push({
        logical: repo.logical, physical, head: repo.head, snapshot,
        ...(repo.requester !== repo.logical && { requester: repo.requester }),
      });
    }
  } catch (e) {
    dropSnapshots(entries, () => {});
    throw e;
  }
  return entries;
}

// The real path of a recorded path, or a refusal: a path that cannot be resolved is never trusted.
function realOrRefuse(path, logical, what) {
  try {
    return realpathSync(path);
  } catch {
    throw new Error(`swarm: refusing ${logical}: its recorded ${what} ${path} cannot be resolved`);
  }
}

// Refuses an entry whose physical path or snapshot is not one this service made: a repo used in place
// carries no snapshot, a clone lives under cloneRoot, and a snapshot lives under the service's snapshot directory.
export function checkRecordedPaths(entries, { settings, inPlace }) {
  const cloneRoot = expandHome(settings.cloneRoot);
  const snapshotRoot = join(homedir(), SERVICE_DIR, "snapshots");
  for (const entry of entries) {
    const bad = (why) => new Error(`swarm: refusing ${entry.logical}: ${why}`);
    if (typeof entry.physical !== "string") throw bad("its recorded physical path is not a string");
    if (entry.snapshot !== null && entry.snapshot !== undefined && typeof entry.snapshot !== "string") throw bad("its recorded snapshot is not a path");
    if (isInPlace(entry)) {
      if (!inPlace(logicalRepoPath(entry.logical))) throw bad("its recorded physical path is the requester's own repo, not a clone");
      if (entry.snapshot) throw bad("a repo used in place has no snapshot");
      continue;
    }
    if (!isUnderRoot(realOrRefuse(entry.physical, entry.logical, "physical path"), realOrRefuse(cloneRoot, entry.logical, "cloneRoot"))) {
      throw bad(`its recorded physical path ${entry.physical} is not under ${cloneRoot}`);
    }
    if (entry.snapshot && !isUnderRoot(realOrRefuse(entry.snapshot, entry.logical, "snapshot"), realOrRefuse(snapshotRoot, entry.logical, "snapshot directory"))) {
      throw bad(`its recorded snapshot ${entry.snapshot} is not under ${snapshotRoot}`);
    }
  }
}

// The path map an ask or prune reuses: the one the run that made the directory recorded. The record
// is a file the requester can place, so each entry passes the checks a run's repos do before it is used.
export function recordedPathMap(resultsDir, cmd, { settings, cfg, git, inPlace }) {
  const rec = readWslRecord(resultsDir);
  if (!rec || !Array.isArray(rec.pathMap)) {
    throw new Error(`swarm: ${cmd} needs a run made through the WSL service — no ${join(resultsDir, "wsl.json")}; run it from Windows with WSL mode on`);
  }
  const repos = rec.pathMap.map((entry) => ({ ...entry, logical: logicalRepoPath(entry.logical) }));
  checkRepoRefs(repos, git);
  checkRoots(repos, cfg);
  checkRecordedPaths(rec.pathMap, { settings, inPlace });
  if (cmd === "prune") {
    for (const entry of rec.pathMap) if (!isInPlace(entry)) syncClone(entry.physical, entry.head);
  }
  return { rec, entries: rec.pathMap };
}
