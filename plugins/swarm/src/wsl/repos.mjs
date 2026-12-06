// Service-side clones of the requester's repos, and the detached snapshot trees built on them.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { SNAPSHOT_REF_PREFIX } from "./capture.mjs";
import { winToWsl } from "./paths.mjs";

const REMOTE = "swarm-logical";

export class ForeignClone extends Error {
  constructor(message) {
    super(message);
    this.name = "ForeignClone";
  }
}

export function runGit(args, { cwd, env, input } = {}) {
  return spawnSync("git", args, { cwd, env, input, encoding: "utf8", windowsHide: true, maxBuffer: Infinity });
}

const lfsEnv = () => ({ ...process.env, GIT_LFS_SKIP_SMUDGE: "1" });

function gitOrThrow(git, cwd, args, opts = {}) {
  const r = git(args, { cwd, ...opts });
  if (r.error || r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd ?? process.cwd()}: ${r.error?.message ?? r.stderr.trim()}`);
  }
  return r.stdout.trim();
}

// git refuses to read a repo owned by another user; trust exactly this path, never a wildcard.
function trustSource(git, source, cwd) {
  const r = git(["config", "--global", "--get-all", "safe.directory"], { cwd });
  const trusted = r.status === 0 ? r.stdout.split(/\r?\n/) : [];
  if (!trusted.includes(source)) gitOrThrow(git, cwd, ["config", "--global", "--add", "safe.directory", source]);
}

function sharesRootCommit(git, physical, source) {
  const sourceRoots = gitOrThrow(git, source, ["-c", `safe.directory=${source}`, "rev-list", "--max-parents=0", "--all"]).split(/\s+/);
  const r = git(["rev-list", "--max-parents=0", "--all"], { cwd: physical });
  if (r.status !== 0) return false;
  return r.stdout.split(/\s+/).some((sha) => sha && sourceRoots.includes(sha));
}

// The repo a requester's path belongs to. A linked worktree's .git is a file naming its gitdir in the
// requester's spelling (`gitdir: C:/...`), which git on this side cannot follow — so a worktree maps
// onto the one clone of its main repo, cloned from the common dir that holds every branch it can name.
export function cloneOrigin(logical, toSource) {
  const source = toSource(logical);
  const dotGit = join(source, ".git");
  const m = lstatSync(dotGit, { throwIfNoEntry: false })?.isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8")) : null;
  if (!m) return { source, repo: logical, name: basename(logical.replace(/\\/g, "/")) };
  const gitdir = resolve(source, toSource(m[1]));
  const commondir = join(gitdir, "commondir");
  const common = existsSync(commondir) ? resolve(gitdir, toSource(readFileSync(commondir, "utf8").trim())) : gitdir;
  const name = basename(common) === ".git" ? basename(dirname(common)) : basename(common).replace(/\.git$/, "");
  // git's own layout: <repo>/.git/worktrees/<name>; anything else keeps the worktree's path as its identity.
  const parts = m[1].split(/[\\/]\.git[\\/]worktrees[\\/]/);
  return { source: common, repo: parts.length === 2 ? parts[0] : logical, name };
}

export function ensureClone(logical, { cloneRoot, branch, toSource = winToWsl, git = runGit }) {
  const { source, repo, name } = cloneOrigin(logical, toSource);
  const physical = join(cloneRoot, name);
  mkdirSync(cloneRoot, { recursive: true });
  if (!existsSync(physical)) {
    trustSource(git, source, cloneRoot);
    gitOrThrow(git, cloneRoot, ["clone", "--origin", REMOTE, ...(branch ? ["--branch", branch] : []), source, physical], { env: lfsEnv() });
  } else {
    if (!sharesRootCommit(git, physical, source)) {
      throw new ForeignClone(`${physical} is not a clone of ${logical}: no root commit in common; move or delete it, or point wsl.cloneRoot elsewhere`);
    }
    trustSource(git, source, cloneRoot);
  }
  const remotes = gitOrThrow(git, physical, ["remote"]).split(/\r?\n/);
  gitOrThrow(git, physical, ["remote", remotes.includes(REMOTE) ? "set-url" : "add", REMOTE, source]);
  gitOrThrow(git, physical, ["config", "swarm.logicalRepo", repo]);
  return physical;
}

export function syncClone(physical, head) {
  gitOrThrow(runGit, physical, ["fetch", REMOTE, `+refs/heads/*:refs/remotes/${REMOTE}/*`, "HEAD"], { env: lfsEnv() });
  if (runGit(["cat-file", "-e", `${head}^{commit}`], { cwd: physical }).status !== 0) {
    throw new Error(`commit ${head} is not in ${physical} after fetching ${REMOTE}`);
  }
}

export function buildSnapshot(physical, head, snapshot, dir, { git = runGit } = {}) {
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`snapshot directory ${dir} already exists; choose a path that does not exist`);
  if (snapshot !== null) {
    if (typeof snapshot !== "string" || !snapshot.startsWith(SNAPSHOT_REF_PREFIX)) {
      throw new Error("invalid snapshot ref");
    }
    gitOrThrow(git, physical, ["check-ref-format", snapshot]);
    gitOrThrow(git, physical, ["fetch", "--no-tags", "--no-write-fetch-head", REMOTE, `${snapshot}:${snapshot}`], { env: lfsEnv() });
  }
  mkdirSync(dirname(dir), { recursive: true });
  gitOrThrow(git, physical, ["worktree", "add", "--detach", dir, snapshot ?? head], { env: lfsEnv() });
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
  if (listed[0] === samePath(dir)) throw new Error(`refusing to remove ${dir}: it is the main worktree of ${physical}; left in place`);
  if (!listed.includes(samePath(dir))) throw new Error(`refusing to remove ${dir}: it is not a worktree of ${physical}; left in place`);
  runGit(["worktree", "remove", "--force", dir], { cwd: physical });
  rmSync(dir, { recursive: true, force: true });
  runGit(["worktree", "prune"], { cwd: physical });
}
