// A run dir is named after the manifest FILE and a result file after the task id,
// so `prior.ok` alone replays a result whose task has since changed — an edited
// prompt or model re-runs nothing, and two manifests sharing a filename (every
// project's generic manifest.json) replay each other's leaves. A result is
// therefore cached only against the hash of the definition that produced it.
import { createHash } from "node:crypto";
import { writeResult, appendRunLog } from "./results.mjs";
import { SERVICE_DIR } from "./wsl/paths.mjs";

// Everything that changes what the leaf does. Deliberately NOT keyed: `id` (it
// already names the file the key lives in), `after`/`when` (graph and gating —
// a re-running dep invalidates through the scheduler's fixed point, and a gate
// change cannot alter the output of a run that already passed it), and
// `timeoutMs`/retries (schedule, not work) — nor the engine's own dispatch text,
// the leaf notices, which rides the prompt rather than being part of it.
const KEY_FIELDS = [
  "prompt", "model", "provider", "fallbackModel", "fallbackProvider", "effort",
  "allowedTools", "cwd", "outputDir", "workspace", "worktreeName", "branchName",
  "contextWindow", "verifyCitations", "returns", "mustRead", "check", "settings",
  "compute", "depAliases", "integrate", "forEach", "childPlan",
  "manifestItem", "manifestIndex", "leafGuard",
];

// Key-order-independent, like manifest.mjs's canonicalize: the same definition
// authored with keys in a different order is the same task.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  }
  return v;
}

// A WSL-mode task's paths, in any field (the service rewrites prompts and mustRead too),
// sit under a snapshot cut fresh on every dispatch (~/.swarm-service/snapshots/<id>/<n>-<repo>),
// so the id is keyed as `*`: left raw, every resume would re-run finished leaves. The
// <n>-<repo> part stays, so repos still key apart.
const SNAPSHOT_ID = new RegExp(`(/${SERVICE_DIR}/snapshots/)([^/"]+)(?=/)`, "g");

function hashKey(task, snapshotId) {
  const def = {};
  for (const k of KEY_FIELDS) if (task?.[k] !== undefined) def[k] = canonical(task[k]);
  const text = JSON.stringify(def).replace(SNAPSHOT_ID, `$1${snapshotId}`);
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function taskKey(task) {
  return hashKey(task, "*");
}

// True when `prior` was made by this definition. A result keyed before ids were masked
// carries its raw snapshot id; re-keying with that id matches it, so an upgrade never
// re-runs a finished WSL leaf.
export function sameDefinition(prior, task) {
  if (prior.key === taskKey(task)) return true;
  const id = [...String(prior.originalCwd ?? prior.cwd ?? "").matchAll(SNAPSHOT_ID)][0]?.[2];
  return id !== undefined && prior.key === hashKey(task, id);
}

// Expansion strips forEach/childPlan off a parent before its aggregate is written;
// pin the key first, or the parent never matches and its dependents re-run forever.
export function pinKey(task) {
  task.pinnedKey ??= taskKey(task);
}

// Every ok:true result must go through here — a keyless one reads as legacy and is
// never invalidated. Clone definitions differ per item, so a clone's key is its own.
export function writeTaskResult(resultsDir, task, result) {
  return writeResult(resultsDir, task.id, { ...result, key: task.pinnedKey ?? taskKey(task) });
}

// Reusable only when the recorded key matches. A result carrying NO key predates
// keying — keep it, so an upgrade never re-spends an in-flight run; only a
// recorded MISMATCH is evidence the work changed. A checked task is the exception:
// its result predates the check, so its output was never held to it. Pure, so a
// reader that must not write to the run log (`resume-preview.mjs`) applies the
// same rule.
export function reusable(prior, task) {
  if (!prior || prior.ok !== true) return false;
  if (prior.key === undefined) return !task?.check?.length;
  return sameDefinition(prior, task);
}

// Ids of the tasks that stay cached: a cached task whose dependency re-executes is
// invalidated too, transitively. `after` is the complete dependency graph.
/** `ids` plus every task downstream of them, transitively — what a redo of `ids` re-runs. */
export function dependentsClosure(tasks, ids) {
  const out = new Set(ids);
  for (let changed = true; changed;) {
    changed = false;
    for (const t of tasks) {
      if (!out.has(t.id) && t.after.some((d) => out.has(d))) { out.add(t.id); changed = true; }
    }
  }
  return out;
}

export function cachedClosure(tasks, isCached) {
  const cached = new Set(tasks.filter(isCached).map((t) => t.id));
  for (let changed = true; changed;) {
    changed = false;
    for (const t of tasks) {
      if (cached.has(t.id) && t.after.some((d) => !cached.has(d))) {
        cached.delete(t.id);
        changed = true;
      }
    }
  }
  return cached;
}

// The cache-miss line is what `status` reads to say why a task re-ran, so it fires
// only on the one state reusable() refuses for a recorded definition: a key mismatch.
export function cacheHit(resultsDir, task, prior) {
  if (reusable(prior, task)) return true;
  if (prior?.ok === true && prior.key !== undefined) {
    appendRunLog(resultsDir, {
      ts: new Date().toISOString(), id: task.id, event: "cache-miss",
      priorKey: prior.key, reason: "task-definition-changed",
    });
  }
  return false;
}
