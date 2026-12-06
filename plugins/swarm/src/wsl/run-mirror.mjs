// The requester's copy of the service's run dirs. Each run is mirrored at the requester's own spelling
// of its results dir, so every reader on this side (status, wait, report, the dashboard) reads a WSL run
// the way it reads a local one. Bytes come only from the service's /runs endpoints.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isInsidePath } from "./run-dirs.mjs";

export const MIRROR_MARK = ".wsl-mirror.json";
const LIST_TIMEOUT_MS = 5_000;

/** The mirror record of `dir` (`{ id, files }`), or null when `dir` is not a mirror. */
export function readMirrorMark(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, MIRROR_MARK), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    return { id: null, files: {} };
  }
}

const auth = (token) => ({ authorization: "Bearer " + token });
const urlOf = (base, id, rel) => base + "/runs/" + [...id.split("/"), ...rel.split("/")].map(encodeURIComponent).join("/");
const sameStamp = (a, b) => Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1];

async function refusal(res) {
  const body = await res.json().catch(() => null);
  return body?.error ?? "HTTP " + res.status;
}

// Written beside its target and renamed over it, with the service's mtime: liveness compares run.log,
// summary.json and the heartbeat by mtime, so download order must not decide them.
async function download(url, file, [, mtimeMs], { token, fetchImpl }) {
  const res = await fetchImpl(url, { headers: auth(token) });
  if (!res.ok) throw new Error(await refusal(res));
  const bytes = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(file), { recursive: true });
  const staged = file + ".mirror-tmp";
  writeFileSync(staged, bytes);
  renameSync(staged, file);
  utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

// A dir is ours to write when it is absent, empty, or already a mirror; anything else is a local run.
function claimable(dir) {
  if (readMirrorMark(dir)) return true;
  try {
    return readdirSync(dir).length === 0;
  } catch (error) {
    return error.code === "ENOENT";
  }
}

async function mirrorRun(run, deps) {
  const dir = resolve(run.dir);
  const had = readMirrorMark(dir)?.files ?? {};
  for (const [rel, stamp] of Object.entries(run.files)) {
    if (!isInsidePath(rel) || rel === MIRROR_MARK) continue;
    const file = join(dir, ...rel.split("/"));
    if (sameStamp(had[rel], stamp) && existsSync(file)) continue;
    await download(urlOf(deps.base, run.id, rel), file, stamp, deps);
  }
  for (const rel of Object.keys(had)) {
    if (!(rel in run.files) && isInsidePath(rel)) rmSync(join(dir, ...rel.split("/")), { force: true });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, MIRROR_MARK), JSON.stringify({ id: run.id, files: run.files }) + "\n");
}

/**
 * Brings every run the service lists into its mirror, fetching only files whose size or mtime moved.
 * Returns `{ mirrored, skipped }`: the dirs written, and `{ dir, reason }` for each run left alone.
 */
export async function mirrorRuns({ base, token, fetchImpl }) {
  const res = await fetchImpl(base + "/runs", { headers: auth(token), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(await refusal(res));
  const { runs } = await res.json();
  const mirrored = [];
  const skipped = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (typeof run?.dir !== "string" || !isAbsolute(run.dir) || typeof run.id !== "string" || !run.files) {
      skipped.push({ dir: String(run?.dir), reason: "not a path this machine can hold" });
    } else if (!claimable(resolve(run.dir))) {
      skipped.push({ dir: run.dir, reason: "it holds a run that is not a WSL mirror" });
    } else {
      try {
        await mirrorRun(run, { base, token, fetchImpl });
        mirrored.push(resolve(run.dir));
      } catch (error) {
        skipped.push({ dir: run.dir, reason: error.message });
      }
    }
  }
  return { mirrored, skipped };
}

/** Asks the service to stop the run `dir` mirrors. Throws when the service refuses. */
export async function stopMirroredRun(dir, { base, token, fetchImpl }) {
  const { id } = readMirrorMark(dir);
  if (typeof id !== "string") throw new Error(`${join(dir, MIRROR_MARK)} names no run`);
  const res = await fetchImpl(base + "/runs/" + id.split("/").map(encodeURIComponent).join("/") + "/stop", { method: "POST", headers: auth(token) });
  if (!res.ok) throw new Error(await refusal(res));
}
