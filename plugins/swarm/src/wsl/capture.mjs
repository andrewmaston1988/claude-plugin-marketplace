// Client-side capture: which repos a manifest touches, and each one's snapshot ref.
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { applyArgsToRawTasks, readManifestJson } from "../manifest.mjs";
import { manifestCwd } from "../manifest-top.mjs";
import { swarmTempDir } from "../temp-dir.mjs";
import { wslToWin } from "./paths.mjs";
import { SNAPSHOT_REF_PREFIX, gitOrThrow, runGit } from "./repos.mjs";

// Null when the directory is missing or not inside a repo; the caller skips it.
function toplevelOf(dir) {
  if (!existsSync(dir)) return null;
  const r = runGit(["rev-parse", "--show-toplevel"], { cwd: dir });
  if (r.error) throw r.error;
  return r.status === 0 ? r.stdout : null;
}

export function collectLogicalRepos(manifestPath, args, cwd, { fromRegistry = false } = {}) {
  const repos = new Map();
  const seen = new Set();
  const add = (dir) => {
    if (seen.has(dir)) return;
    seen.add(dir);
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
  const head = gitOrThrow(runGit, toplevel, ["rev-parse", "HEAD"]);
  const ref = runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd: toplevel });
  const branch = ref.status === 0 ? ref.stdout : null;
  if (runId === null) return { logical, head, branch, snapshot: null };
  if (typeof runId !== "string") throw new TypeError("snapshot run ID must be a string or null");

  const snapshot = SNAPSHOT_REF_PREFIX + runId;
  gitOrThrow(runGit, toplevel, ["check-ref-format", snapshot]);
  const tmp = swarmTempDir("snapshot-index-");
  const opts = { env: { ...process.env, GIT_INDEX_FILE: join(tmp, "index") } };
  try {
    gitOrThrow(runGit, toplevel, ["read-tree", head], opts);
    // HEAD plus tracked working-tree changes: `-u` carries edits and deletions to files Git
    // already tracks, never a new untracked one — commit it to reach the snapshot.
    gitOrThrow(runGit, toplevel, ["add", "-u"], opts);
    const tree = gitOrThrow(runGit, toplevel, ["write-tree"], opts);
    let commit;
    if (tree === gitOrThrow(runGit, toplevel, ["rev-parse", head + "^{tree}"])) {
      // A clean tree needs no snapshot: the ref is HEAD itself, since committing would make an
      // empty "Swarm snapshot" commit on every writer leaf's branch that says nothing new.
      commit = head;
    } else {
      commit = gitOrThrow(runGit, toplevel, [
        "-c", "user.name=Swarm", "-c", "user.email=swarm@localhost",
        "commit-tree", tree, "-p", head, "--no-gpg-sign", "-m", "Swarm snapshot",
      ], opts);
    }
    gitOrThrow(runGit, toplevel, ["update-ref", snapshot, commit], opts);
    return { logical, head, branch, snapshot };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
