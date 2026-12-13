// What a resume would re-run, so validate can say it before `run` adopts a
// results dir. Deliberately never calls cacheHit: that appends a cache-miss line
// to run.log, and validate describes a run — it must not write into one.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readResult, resultPath } from "./results.mjs";
import { runLiveness } from "./runlog.mjs";
import { reusable, sameDefinition } from "./task-key.mjs";

// A result file that exists but does not parse (a live engine mid-write) is not
// a missing one — "new" would understate what resume does.
const UNREADABLE = { unreadable: true };

function readPreviewResult(dir, id) {
  const prior = readResult(dir, id);
  if (prior) return prior;
  return existsSync(resultPath(dir, id)) ? UNREADABLE : null;
}

// An initialised run dir with no results yet is a run that never finished a leaf,
// not an earlier run to warn about.
function holdsResults(dir) {
  try {
    return readdirSync(join(dir, "results")).some((name) => name.endsWith(".json"));
  } catch {
    return false;
  }
}

// Why this task runs again, or null when its stored result is reusable.
function rerunReason(prior, task) {
  if (!prior) return "new";
  if (prior.unreadable) return "unreadable";
  if (reusable(prior, task)) return null;
  return prior.ok !== true ? "previous run failed" : "definition changed";
}

// runLiveness reports all-null both for a live engine and for a dir with no
// run.log at all, so the log's presence is what tells the two apart. A stopped or
// aborted run is its own terminal state, never a plain finish.
function engineState(dir, state) {
  if (!existsSync(join(dir, "run.log"))) return "no run.log";
  if (state.stoppedMs != null) return "stopped";
  if (state.abortedMs != null) return "aborted";
  if (state.finishedMs != null) return "finished";
  return "live engine";
}

// id -> why it re-executes on a resume, or null when reused. A reused task is invalidated by a re-executing
// dependency, transitively — the scheduler's own fixed point.
function rerunReasons(plan, read) {
  const dir = plan.resultsDir;
  if (!dir || !holdsResults(dir)) return null;
  const tasks = plan.tasks || [];
  const reason = new Map(tasks.map((t) => [t.id, rerunReason(read(dir, t.id), t)]));
  for (let changed = true; changed;) {
    changed = false;
    for (const t of tasks) {
      if (reason.get(t.id)) continue;
      const dep = (t.after || []).find((d) => reason.get(d));
      if (dep === undefined) continue;
      reason.set(t.id, `depends on ${dep}`);
      changed = true;
    }
  }
  return reason;
}

// The ids a resume re-executes, or null when every task executes (no earlier run).
export function rerunIds(plan, { readResult: read = readPreviewResult } = {}) {
  const reason = rerunReasons(plan, read);
  return reason && new Set([...reason].filter(([, why]) => why).map(([id]) => id));
}

export function resumePreview(plan, { readResult: read = readPreviewResult, liveness = runLiveness } = {}) {
  const reason = rerunReasons(plan, read);
  if (!reason) return [];
  const dir = plan.resultsDir;
  const rerun = (plan.tasks || []).filter((t) => reason.get(t.id));
  if (!rerun.length) return [];
  const state = engineState(dir, liveness(dir));
  const listed = rerun.map((t) => `${t.id} (${reason.get(t.id)})`).join(", ");
  // Clones and child leaves exist only after expansion, so their own keys are
  // unknowable here — name the parent and say when they get checked.
  const expanded = rerun.flatMap((t) => [
    ...(t.forEach ? [`clones of ${t.id} are checked when they expand`] : []),
    ...(t.childPlan ? [`child leaves of ${t.id} are checked when they expand`] : []),
  ]);
  const tail = expanded.length ? ` — ${expanded.join("; ")}` : "";
  return [`results dir ${dir} holds an earlier run (${state}); on resume these re-execute: ${listed}${tail}`];
}

// The ids of finished results a changed definition would silently re-run: ok and
// keyed, but no longer matching the task they sit under. A keyless result is legacy
// and kept as today; failed, unreadable and new tasks may change freely, so none is refused.
export function changedFinished(plan, { readResult: read = readPreviewResult } = {}) {
  const dir = plan.resultsDir;
  if (!dir || !holdsResults(dir)) return [];
  return (plan.tasks || [])
    .filter((t) => {
      const prior = read(dir, t.id);
      return prior?.ok === true && prior.key !== undefined && !sameDefinition(prior, t);
    })
    .map((t) => t.id);
}

// The refusal for changedFinished's ids. It names the three ways out, and no flag
// (--force, --redo) gets past it: a wrong answer is `swarm ask`, a new definition is a new run.
export function changedFinishedRefusal(dir, ids) {
  return `refusing to run: ${ids.join(", ")} finished under a different definition in ${dir}. `
    + "Put the task back as it was to resume; or ask the finished leaf to correct its answer with `swarm ask`; "
    + "or give the new definition its own run (rename the manifest or set `resultsDir`).";
}
