// Client-side capture: which repos a manifest touches, and each one's HEAD and dirty state.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { applyArgsToRawTasks, readManifestJson } from "../manifest.mjs";
import { manifestCwd } from "../manifest-top.mjs";
import { wslToWin } from "./paths.mjs";

const DEFAULT_CAP_BYTES = 50 * 1024 * 1024;
const LARGEST_SHOWN = 5;

export class SnapshotTooLarge extends Error {
  constructor(message) {
    super(message);
    this.name = "SnapshotTooLarge";
  }
}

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

export function captureRepo(toplevel, { capBytes = DEFAULT_CAP_BYTES } = {}) {
  const logical = logicalOf(toplevel);
  const head = gitOrThrow(toplevel, ["rev-parse", "HEAD"]).toString().trim();
  const ref = git(toplevel, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = ref.status === 0 ? ref.stdout.toString().trim() : null;
  const diff = gitOrThrow(toplevel, ["diff", "--binary", "--no-textconv", "--no-ext-diff", "HEAD"], { maxBuffer: Infinity });
  const listed = gitOrThrow(toplevel, ["ls-files", "--others", "--exclude-standard", "-z"], { maxBuffer: Infinity })
    .toString("utf8").split("\0").filter(Boolean);
  const untracked = listed.flatMap((path) => {
    const abs = join(toplevel, path);
    const st = lstatSync(abs);
    // An untracked nested repo is listed as its directory; it is not this repo's content.
    if (st.isDirectory()) return [];
    if (st.isSymbolicLink()) {
      const target = readlinkSync(abs);
      return [{ path, mode: st.mode, size: Buffer.byteLength(target), target }];
    }
    return [{ path, mode: st.mode, size: st.size }];
  });

  const total = diff.length + untracked.reduce((n, f) => n + f.size, 0);
  if (total > capBytes) {
    const largest = [...untracked].sort((a, b) => b.size - a.size).slice(0, LARGEST_SHOWN)
      .map((f) => `${f.path} (${f.size} bytes)`);
    throw new SnapshotTooLarge(
      `snapshot of ${logical} is ${total} bytes, over the ${capBytes}-byte cap ` +
      `(tracked diff ${diff.length} bytes); largest untracked files: ${largest.join(", ") || "none"} — ` +
      `commit, remove or gitignore them to shrink the snapshot`
    );
  }
  if (!diff.length && !untracked.length) return { logical, head, branch, snapshot: null };

  return {
    logical,
    head,
    branch,
    snapshot: {
      diff: diff.toString("base64"),
      untracked: untracked.map((f) => ({
        path: f.path,
        mode: f.mode,
        data: (f.target !== undefined ? Buffer.from(f.target) : readFileSync(join(toplevel, f.path))).toString("base64"),
      })),
    },
  };
}
