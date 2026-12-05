// Moves run branches from a physical clone back to the requester's logical repo, and
// prunes them once they are no longer needed.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { listTreeRecords } from "../worktree.mjs";
import { winToWsl } from "./paths.mjs";

const WSL_RECORD = "wsl.json";

// The service runs in WSL, where a logical path such as C:/code/repo is /mnt/c/code/repo.
const gitPath = (p) => (process.platform === "win32" ? p : winToWsl(p));

export function readWslRecord(resultsDir) {
  const file = join(resolve(resultsDir), WSL_RECORD);
  let rec;
  try {
    rec = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new Error(`${file} is unreadable (${err.message}) — fix or delete it`);
  }
  if (rec === null || typeof rec !== "object" || Array.isArray(rec)) throw new Error(`${file} is not a WSL record — fix or delete it`);
  return rec;
}

export function writeWslRecord(resultsDir, rec) {
  const path = join(resolve(resultsDir), WSL_RECORD);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path + ".tmp", JSON.stringify(rec, null, 2) + "\n");
  renameSync(path + ".tmp", path);
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return {
    ok: r.status === 0,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr || r.error?.message || "").trim(),
  };
}

function refSha(dir, ref) {
  const r = git(dir, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return r.ok ? r.stdout : null;
}

function isAncestor(dir, ancestor, descendant) {
  return git(dir, ["merge-base", "--is-ancestor", ancestor, descendant]).ok;
}

// The worktree path a logical branch is checked out in, or null.
function checkedOutWorktree(logical, branch) {
  const r = git(logical, ["worktree", "list", "--porcelain"]);
  let path = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

function logicalRepos(rec) {
  return [...new Map(rec.pathMap.map((e) => [e.logical, e])).values()];
}

function pushRef(physical, logical, branch, sha, lease) {
  const args = ["push"];
  if (lease) args.push(`--force-with-lease=refs/heads/${branch}:${lease}`);
  args.push(logical, `${sha}:refs/heads/${branch}`);
  const r = git(physical, args);
  return r.ok ? null : `push to ${logical} refused: ${r.stderr}`;
}

// `{ reason }` when a branch may not be pushed, else `{ lease }`: the tip to lease against, or null for a fast-forward.
function pushPlan(rec, runPrefix, logical, physical, branch, sha) {
  const ref = `refs/heads/${branch}`;
  const busy = checkedOutWorktree(logical, branch);
  if (busy) return { reason: `${branch} is checked out in ${busy} in the logical repo; refusing to move it` };
  const tip = refSha(logical, ref);
  if (tip === null || isAncestor(physical, tip, sha)) return { lease: null };
  const last = rec.pushed[branch];
  if (last === undefined) return { reason: `${branch} has commits the logical repo lacks and was not pushed by swarm` };
  if (!branch.startsWith(runPrefix)) return { reason: `${branch} is not under ${runPrefix}; refusing a non-fast-forward push` };
  if (tip !== last) return { reason: `${branch} moved in the logical repo to ${tip} since swarm pushed ${last}; refusing to overwrite` };
  return { lease: last };
}

function recordOutcome(rec, runPrefix, branch, sha, reason) {
  rec.failures = (rec.failures ?? []).filter((f) => f.branch !== branch);
  if (reason !== null) rec.failures.push({ branch, reason });
  else if (branch.startsWith(runPrefix)) rec.pushed[branch] = sha;
}

// A tree records the task's cwd, which can lie below the repo's toplevel; the deepest mapped repo holding it owns it.
function owningEntry(pathMap, repo) {
  let best = null;
  for (const entry of pathMap) {
    if (repo !== entry.physical && !repo.startsWith(`${entry.physical}/`)) continue;
    if (!best || entry.physical.length > best.physical.length) best = entry;
  }
  return best;
}

// `inPlace` lists the entries whose repo the run used directly: their branches are already in the logical repo.
export function pushBack(resultsDir, rec, { runPrefix, inPlace = [] }) {
  const pushed = [];
  const failed = [];
  const seen = new Set();
  for (const tree of listTreeRecords(resultsDir)) {
    if (typeof tree.repo !== "string" || typeof tree.branch !== "string") continue;
    const entry = owningEntry([...rec.pathMap, ...inPlace], tree.repo);
    if (inPlace.includes(entry)) continue;
    const physical = entry?.physical ?? tree.repo;
    const key = JSON.stringify([physical, tree.branch]);
    if (seen.has(key)) continue;
    seen.add(key);
    const branch = tree.branch;
    const sha = refSha(physical, `refs/heads/${branch}`);
    if (sha === null) continue;
    if (!entry) {
      const reason = `${tree.repo} is under no mapped clone; its commits stay in the distro`;
      recordOutcome(rec, runPrefix, branch, sha, reason);
      failed.push({ branch, reason });
      continue;
    }
    const logical = gitPath(entry.logical);
    const plan = pushPlan(rec, runPrefix, logical, physical, branch, sha);
    const reason = plan.reason ?? pushRef(physical, logical, branch, sha, plan.lease);
    recordOutcome(rec, runPrefix, branch, sha, reason);
    if (reason) failed.push({ branch, reason });
    else pushed.push({ branch, sha });
  }
  return { pushed, failed };
}

export function prunePushed(rec, branches) {
  const deleted = [];
  const kept = [];
  for (const branch of branches) {
    const last = rec.pushed[branch];
    if (last === undefined) { kept.push({ branch, reason: "not pushed by swarm" }); continue; }
    const ref = `refs/heads/${branch}`;
    const reason = pruneReason(rec, branch, ref, last);
    if (reason) { kept.push({ branch, reason }); continue; }
    delete rec.pushed[branch];
    deleted.push(branch);
  }
  return { deleted, kept };
}

// Deletes the branch from every logical repo that has it; a reason when any refuses.
function pruneReason(rec, branch, ref, last) {
  const live = logicalRepos(rec).filter((e) => refSha(gitPath(e.logical), ref) !== null);
  for (const entry of live) {
    const logical = gitPath(entry.logical);
    const busy = checkedOutWorktree(logical, branch);
    if (busy) return `${branch} is checked out in ${busy} in the logical repo`;
    const tip = refSha(logical, ref);
    if (tip !== last) return `${branch} moved in the logical repo to ${tip} since swarm pushed ${last}`;
  }
  for (const entry of live) {
    const r = git(entry.physical, ["push", `--force-with-lease=${ref}:${last}`, gitPath(entry.logical), `:${ref}`]);
    if (!r.ok) return `delete in ${entry.logical} refused: ${r.stderr}`;
  }
  return null;
}
