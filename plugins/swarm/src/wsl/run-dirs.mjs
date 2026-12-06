// Where the service keeps run dirs: on the distro's own disk, under ~/.swarm-service/runs, one dir
// per requester-spelled results dir. The requester never reads them in place; it mirrors them through
// the service's /runs endpoints (run-mirror.mjs).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { stopPath } from "../results.mjs";
import { isWindowsPath, wslToWin } from "./paths.mjs";
import { readWslRecord } from "../wsl-record.mjs";
import { SERVICE_DIR } from "./request-repos.mjs";

export const serviceRunsRoot = () => join(homedir(), SERVICE_DIR, "runs");

const slash = (path) => path.replace(/\\/g, "/");
const SEGMENT = /^(?!\.\.?$)[^/\\\0]+$/;

/** Whether a `/`-separated path stays inside the dir it is joined to. */
export const isInsidePath = (path) => typeof path === "string" && path.split("/").every((segment) => SEGMENT.test(segment));

const canonical = (path) => slash(wslToWin(path) ?? path).replace(/\/+$/, "");

/**
 * The service's dir holding the run dirs a requester files under `requesterBase`. `/mnt/c/x` and `C:\x`
 * name the same one, and a Windows spelling is case-folded, as Windows folds it. The base is hashed so
 * any requester depth fits one ext4 name.
 */
export function serviceRunsBase(requesterBase, root) {
  const base = canonical(requesterBase);
  const folded = isWindowsPath(base + "/") ? base.toLowerCase() : base;
  return join(root, createHash("sha1").update(folded || "/").digest("hex").slice(0, 16));
}

/** The service's dir for a requester's results dir: its base's dir, then the run's own name. */
export function serviceRunDir(requesterDir, root) {
  const dir = canonical(requesterDir);
  const cut = dir.lastIndexOf("/");
  const name = dir.slice(cut + 1);
  if (cut < 0 || !SEGMENT.test(name)) throw new Error(`swarm: ${requesterDir} does not name a results directory`);
  return join(serviceRunsBase(dir.slice(0, cut), root), name);
}

const readdir = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

// Regular files only: a symlink in a run dir is never followed out of it.
function listFiles(dir, prefix = "", files = {}) {
  for (const name of readdir(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory()) listFiles(path, prefix + name + "/", files);
    else if (stat?.isFile()) files[prefix + name] = [stat.size, stat.mtimeMs];
  }
  return files;
}

/** Every run dir that recorded its requester's spelling, with each file's `[size, mtimeMs]`. */
export function listServiceRuns(root) {
  const runs = [];
  for (const key of readdir(root)) {
    for (const name of readdir(join(root, key))) {
      const dir = join(root, key, name);
      let record;
      try {
        record = readWslRecord(dir);
      } catch {
        continue;
      }
      if (typeof record?.requester === "string") runs.push({ id: key + "/" + name, dir: record.requester, files: listFiles(dir) });
    }
  }
  return runs;
}

// The run dir an endpoint names by `<key>/<name>`, or null.
export function runDirById(root, key, name) {
  if (!SEGMENT.test(key) || !SEGMENT.test(name)) return null;
  const dir = join(root, key, name);
  return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null;
}

/** A regular file inside a run dir, or null for anything that would leave it or is not a file. */
export function runFile(dir, segments) {
  if (!segments.length || !segments.every((segment) => SEGMENT.test(segment))) return null;
  const file = join(dir, ...segments);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
  const inside = relative(realpathSync(dir), realpathSync(file));
  return inside && !inside.startsWith(".." + sep) && inside !== ".." ? file : null;
}

/** Asks the run's engine to stop, the way `swarm stop` does in place. False when no run was started there. */
export function stopServiceRun(dir) {
  if (!existsSync(join(dir, "run.log"))) return false;
  writeFileSync(stopPath(dir), "");
  return true;
}
