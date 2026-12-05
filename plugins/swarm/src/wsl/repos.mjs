// Service-side clones of the requester's repos, and the detached snapshot trees built on them.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { winToWsl } from "./paths.mjs";

const REMOTE = "swarm-logical";
const REMEDY_APPLY = "— commit or stash those changes on Windows, or retry the run";
const REMEDY_ENTRY = "— remove or rename that file in your checkout";

export class ForeignClone extends Error {
  constructor(message) {
    super(message);
    this.name = "ForeignClone";
  }
}

export class SnapshotApplyFailed extends Error {
  constructor(message) {
    super(message);
    this.name = "SnapshotApplyFailed";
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

function namedFiles(stderr) {
  const names = [];
  for (const line of stderr.split(/\r?\n/)) {
    const m = /^error: patch failed: (.+):\d+$/.exec(line)
      ?? /^error: (.+): (?:patch does not apply|does not exist in index|already exists in working directory|No such file or directory)$/.exec(line);
    if (m && !names.includes(m[1])) names.push(m[1]);
  }
  return names;
}

function applyDiff(dir, head, diff) {
  const r = runGit(["apply", "--binary"], { cwd: dir, input: Buffer.from(diff, "base64") });
  if (r.error || r.status !== 0) {
    const stderr = (r.stderr || r.error?.message || "").trim();
    throw new SnapshotApplyFailed(`snapshot does not apply to ${head} (${namedFiles(stderr).join(", ") || "files not named by git"}): ${stderr} ${REMEDY_APPLY}`);
  }
}

function confinedTarget(dir, path) {
  const root = resolve(dir);
  const abs = resolve(root, path);
  const rel = relative(root, abs);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new SnapshotApplyFailed(`untracked ${path} would be written outside the snapshot tree ${REMEDY_ENTRY}`);
  }
  let cur = root;
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new SnapshotApplyFailed(`untracked ${path} is reached through a symlink in the snapshot tree ${REMEDY_ENTRY}`);
    }
  }
  return abs;
}

function writeUntracked(dir, { path, mode, data }) {
  const abs = confinedTarget(dir, path);
  const bytes = Buffer.from(data, "base64");
  try {
    mkdirSync(dirname(abs), { recursive: true });
    if ((mode & 0o170000) === 0o120000) {
      symlinkSync(bytes.toString("utf8"), abs);
    } else {
      writeFileSync(abs, bytes);
      chmodSync(abs, mode & 0o777);
    }
  } catch (e) {
    throw new SnapshotApplyFailed(`could not write untracked ${path} into the snapshot: ${e.message} ${REMEDY_ENTRY}`);
  }
}

export function buildSnapshot(physical, head, snapshot, dir, { git = runGit } = {}) {
  if (lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`snapshot directory ${dir} already exists; choose a path that does not exist`);
  mkdirSync(dirname(dir), { recursive: true });
  gitOrThrow(git, physical, ["worktree", "add", "--detach", dir, head], { env: lfsEnv() });
  try {
    if (snapshot?.diff) applyDiff(dir, head, snapshot.diff);
    for (const f of snapshot?.untracked ?? []) writeUntracked(dir, f);
  } catch (e) {
    try {
      removeSnapshot(physical, dir);
    } catch {
      // The apply error is the one to report; a failed cleanup must not replace it.
    }
    throw e;
  }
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
