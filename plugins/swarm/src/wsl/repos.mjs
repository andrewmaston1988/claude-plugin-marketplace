// Service-side clones and detached worktrees built from refs the requester pushed.
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SNAPSHOT_REF_PREFIX } from "./capture.mjs";
import { isWindowsPath } from "./paths.mjs";

export class ForeignClone extends Error {}

export function runGit(args, { cwd, env, input } = {}) {
  return spawnSync("git", args, { cwd, env, input, encoding: "utf8", windowsHide: true, maxBuffer: Infinity });
}

export const expandHome = (path) => path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

function gitOrThrow(git, cwd, args, opts = {}) {
  const r = git(args, { cwd, ...opts });
  if (r.error || r.status !== 0) {
    throw new Error("git " + args.join(" ") + " failed in " + cwd + ": " + (r.error?.message ?? r.stderr.trim()));
  }
  return r.stdout.trim();
}

const repoKey = (path) => {
  const slashed = path.replaceAll("\\", "/");
  return isWindowsPath(slashed) || slashed.startsWith("//") ? slashed.toLowerCase() : slashed;
};

export function clonePath(cloneRoot, name) {
  if (typeof name !== "string" || !/^[^/\\:*?"<>|\x00-\x1f]+$/.test(name) || /[. ]$/.test(name)) {
    throw new ForeignClone("invalid Git clone name");
  }
  return join(cloneRoot, name);
}

export function cloneIdentity(physical, git = runGit) {
  if (!lstatSync(physical, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(join(physical, ".git"), { throwIfNoEntry: false })?.isDirectory()) return null;
  const result = git(["config", "--local", "--get", "swarm.logicalRepo"], { cwd: physical });
  return result.status === 0 ? result.stdout.trim() : null;
}

export function ensureClone({ name, logical }, { cloneRoot, create = false, git = runGit }) {
  const physical = clonePath(cloneRoot, name);
  if (typeof logical !== "string" || !logical.trim() || /[\r\n\0]/.test(logical)) {
    throw new ForeignClone("invalid logical Git repo");
  }
  if (create && !lstatSync(physical, { throwIfNoEntry: false })) {
    mkdirSync(cloneRoot, { recursive: true });
    const temp = mkdtempSync(join(cloneRoot, ".swarm-init-"));
    try {
      gitOrThrow(git, temp, ["init", "--quiet"]);
      gitOrThrow(git, temp, ["config", "--local", "swarm.logicalRepo", logical]);
      renameSync(temp, physical);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  const identity = cloneIdentity(physical, git);
  if (identity === null || repoKey(identity) !== repoKey(logical)) {
    throw new ForeignClone(physical + " is not a registered clone of " + logical + "; check wsl.cloneRoot for a name collision");
  }
  return physical;
}

export function syncClone(physical, head, snapshot, { git = runGit } = {}) {
  if (typeof snapshot !== "string" || !snapshot.startsWith(SNAPSHOT_REF_PREFIX)) throw new Error("invalid snapshot ref");
  gitOrThrow(git, physical, ["check-ref-format", snapshot]);
  const commit = gitOrThrow(git, physical, ["rev-parse", "--verify", snapshot + "^{commit}"]);
  const parent = gitOrThrow(git, physical, ["rev-parse", "--verify", commit + "^"]);
  if (parent !== head) throw new Error("pushed snapshot " + snapshot + " does not have " + head + " as its parent");
  return commit;
}

export function buildSnapshot(physical, head, snapshot, dir, { git = runGit } = {}) {
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error("snapshot directory " + dir + " already exists; choose a path that does not exist");
  const commit = syncClone(physical, head, snapshot, { git });
  mkdirSync(dirname(dir), { recursive: true });
  gitOrThrow(git, physical, ["worktree", "add", "--detach", dir, commit], { env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" } });
  return dir;
}

const samePath = (p) => {
  const normal = resolve(p).replace(/\\/g, "/");
  return process.platform === "win32" ? normal.toLowerCase() : normal;
};

export function removeSnapshot(physical, dir) {
  const listed = gitOrThrow(runGit, physical, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => samePath(line.slice("worktree ".length)));
  // The main worktree is listed first; removing it would delete the clone itself.
  if (listed[0] === samePath(dir)) throw new Error("refusing to remove " + dir + ": it is the main worktree of " + physical + "; left in place");
  if (!listed.includes(samePath(dir))) throw new Error("refusing to remove " + dir + ": it is not a worktree of " + physical + "; left in place");
  gitOrThrow(runGit, physical, ["worktree", "remove", "--force", dir]);
}
