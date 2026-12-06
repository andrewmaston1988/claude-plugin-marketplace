// Client-side capture: which repos a manifest touches, and each one's snapshot ref.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { applyArgsToRawTasks, readManifestJson } from "../manifest.mjs";
import { manifestCwd } from "../manifest-top.mjs";
import { swarmTempDir } from "../temp-dir.mjs";
import { wslToWin } from "./paths.mjs";

export const SNAPSHOT_REF_PREFIX = "refs/swarm/snapshot/";

function git(cwd, args, opts = {}) {
  return spawnSync("git", args, { cwd, windowsHide: true, ...opts });
}

function gitOrThrow(cwd, args, opts) {
  const r = git(cwd, args, opts);
  if (r.error || r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${r.error?.message ?? String(r.stderr).trim()}`);
  }
  return r.stdout;
}

// Null when the directory is missing or not inside a repo; the caller skips it.
function toplevelOf(dir) {
  if (!existsSync(dir)) return null;
  const r = git(dir, ["rev-parse", "--show-toplevel"]);
  if (r.error) throw r.error;
  return r.status === 0 ? r.stdout.toString().trim() : null;
}

export function collectLogicalRepos(manifestPath, args, cwd, { fromRegistry = false } = {}) {
  const repos = new Map();
  const add = (dir) => {
    const top = toplevelOf(dir);
    if (top === null) return;
    const key = top.toLowerCase();
    if (!repos.has(key)) repos.set(key, top.replace(/\\/g, "/"));
  };
  const cwdOf = (t, base) => (typeof t?.cwd === "string" && t.cwd ? resolve(base, t.cwd) : base);

  const root = readManifestJson(resolve(cwd, manifestPath));
  const manifestDir = manifestCwd(root, cwd, []);
  const childBase = fromRegistry ? dirname(resolve(cwd, manifestPath)) : manifestDir;
  const tasks = Array.isArray(root.tasks) ? root.tasks : [];
  applyArgsToRawTasks(tasks, args, new Set(), [], () => "task");

  add(manifestDir);
  for (const t of tasks) {
    add(cwdOf(t, manifestDir));
    if (typeof t?.manifest === "string" && t.manifest) {
      const child = readManifestJson(resolve(childBase, t.manifest));
      const childTasks = Array.isArray(child?.tasks) ? child.tasks : [];
      applyArgsToRawTasks(childTasks, args, new Set(), [], () => "task");
      for (const ct of childTasks) add(cwdOf(ct, manifestDir));
    }
  }
  return [...repos.values()];
}

// A distro toplevel under /mnt is the Windows spelling of the same repo; other Linux paths stay as they are.
export function logicalOf(toplevel) {
  return (wslToWin(toplevel) ?? toplevel).replace(/\\/g, "/");
}

export function captureRepo(toplevel, runId) {
  const logical = logicalOf(toplevel);
  const head = gitOrThrow(toplevel, ["rev-parse", "HEAD"]).toString().trim();
  const ref = git(toplevel, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = ref.status === 0 ? ref.stdout.toString().trim() : null;
  if (runId === null) return { logical, head, branch, snapshot: null };
  if (typeof runId !== "string") throw new TypeError("snapshot run ID must be a string or null");

  const snapshot = SNAPSHOT_REF_PREFIX + runId;
  gitOrThrow(toplevel, ["check-ref-format", snapshot]);
  const tmp = swarmTempDir("snapshot-index-");
  const opts = { env: { ...process.env, GIT_INDEX_FILE: join(tmp, "index") } };
  try {
    gitOrThrow(toplevel, ["read-tree", head], opts);
    gitOrThrow(toplevel, ["add", "-A"], opts);
    const tree = gitOrThrow(toplevel, ["write-tree"], opts).toString().trim();
    const commit = gitOrThrow(toplevel, [
      "-c", "user.name=Swarm", "-c", "user.email=swarm@localhost",
      "commit-tree", tree, "-p", head, "--no-gpg-sign", "-m", "Swarm snapshot",
    ], opts).toString().trim();
    gitOrThrow(toplevel, ["update-ref", snapshot, commit], opts);
    return { logical, head, branch, snapshot };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
