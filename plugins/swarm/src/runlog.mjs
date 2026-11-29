// One reader for a run's on-disk records. run.log is the truth for state; the
// manifest snapshot supplies the graph; summary.json says when it finished.
// Pure data out — the roster, the statusline glyph and the dashboard all render
// from this, so none of them carries its own parser.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, resolve, basename, dirname } from "node:path";
import { DIGEST_ID } from "./digest.mjs";
import { cloneId, childId, parseCloneId } from "./leaf-ids.mjs";
export { cloneId, childId, parseCloneId };
import { readHeartbeat, inferStoredIdentity } from "./results.mjs";
import { waveDepths } from "./waves.mjs";

// Non-terminal, non-doomed: a leaf waiting out a backoff or model fallback. Lives here
// rather than in the scheduler because it is state vocabulary, and two modules read it.
export const ALIVE_STATES = new Set(["pending", "running", "retrying"]);

// Does a `results/<id>.json` on disk belong to a PREVIOUS attempt? readRunLog clears
// per-leaf state on every run-start, so `state` is always this attempt's — and a leaf
// that has not settled in this attempt cannot have written the file sitting there.
//
// `undefined` — no row in this attempt's roster at all — is superseded by construction.
// A forEach clone joins the roster ONLY through the log's `expand` event and is never in
// manifest.tasks, so topology() cannot backfill it: an expansion that contracts on resume
// (3 items, then 2) leaves `fix[2].json` on disk with nothing to match it.
//
// Asking "is it unsettled" rather than "is it settled" is deliberate. The settled
// vocabulary includes compound states reached only through a variable (`failed:timeout`,
// classifyFailure in src/scheduler/run-task.mjs), and a whitelist that missed one would
// HIDE a real result — the worse failure of the two.
//
// Deliberately not an mtime comparison: a touch (restore, copy, AV scan) would mark a
// finished result superseded permanently, which is what summarySuperseded's own comment
// warns against and what the #240 review removed one level up.
export function resultSuperseded(state) {
  return state === undefined || ALIVE_STATES.has(state);
}

// Parse run.log text into per-task rows in roster order. `now` stands in for a
// missing timestamp (pre-ts logs) and anchors quietMs.
export function readRunLog(content, { now = Date.now() } = {}) {
  let roster = [];
  let startedMs = null;
  let enginePid = null;
  const state = new Map();
  const tokens = new Map();
  const turns = new Map();
  const durations = new Map();
  const runningSince = new Map();
  const activity = new Map();
  const lastEvent = new Map();
  const clones = new Map();   // parent -> count
  const children = new Map(); // node -> [ids]
  const coverage = new Map(); // id -> mustRead coverage, when the leaf had one
  const rosterTask = (task) => {
    const row = typeof task === "string" ? { id: task, model: "?" } : { ...task };
    const inferred = inferStoredIdentity(row.model);
    return {
      ...row,
      ...(!row.provider && inferred.provider ? { provider: inferred.provider } : {}),
      ...(!row.runner && inferred.runner ? { runner: inferred.runner } : {}),
      ...(!row.provider && inferred.provider ? { providerInferred: true } : {}),
      ...(!row.runner && inferred.runner ? { runnerInferred: true } : {}),
    };
  };
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // torn tail write mid-run
    }
    if (!entry || typeof entry !== "object") continue; // `null` parses; it is not an event
    if (entry.event === "run-start") {
      // pre-token logs recorded plain id strings
      roster = (entry.tasks || []).map(rosterTask);
      startedMs = Date.parse(entry.ts) || now;
      enginePid = Number.isInteger(entry.pid) ? entry.pid : null;
      state.clear(); tokens.clear(); turns.clear(); durations.clear(); runningSince.clear();
      activity.clear(); lastEvent.clear(); clones.clear(); children.clear(); coverage.clear();
      continue;
    }
    if (entry.event === "expand") {
      // forEach clones join the roster directly under their parent
      const rows = Array.from({ length: entry.clones || 0 }, (_, i) => ({
        id: cloneId(entry.id, i), model: entry.model || "?",
        ...(entry.provider ? { provider: entry.provider } : {}),
        ...(entry.runner ? { runner: entry.runner } : {}),
      }));
      const idx = roster.findIndex((r) => r.id === entry.id);
      roster.splice(idx < 0 ? roster.length : idx + 1, 0, ...rows);
      clones.set(entry.id, entry.clones || 0);
      continue;
    }
    if (entry.event === "expand-manifest") {
      // spliced child tasks join under their node, each with its own model
      const rows = (entry.children || []).map((c) => ({
        id: c.id, model: c.model || "?",
        ...(c.provider ? { provider: c.provider } : {}),
        ...(c.runner ? { runner: c.runner } : {}),
      }));
      const idx = roster.findIndex((r) => r.id === entry.id);
      roster.splice(idx < 0 ? roster.length : idx + 1, 0, ...rows);
      children.set(entry.id, rows.map((r) => r.id));
      continue;
    }
    if (!entry.id) continue;
    const row = roster.find((item) => item.id === entry.id);
    if (row) {
      if (entry.event === "fallback") {
        const fallbackModel = entry.toModel ?? entry.to;
        if (fallbackModel) {
          row.model = fallbackModel;
          if (entry.toProvider) row.provider = entry.toProvider;
          else delete row.provider;
          delete row.runner;
          delete row.providerInferred;
          delete row.runnerInferred;
        }
      }
      if (entry.provider) { row.provider = entry.provider; delete row.providerInferred; }
      if (entry.runner) { row.runner = entry.runner; delete row.runnerInferred; }
      const inferred = inferStoredIdentity(row.model);
      if (!row.provider && inferred.provider) { row.provider = inferred.provider; row.providerInferred = true; }
      if (!row.runner && inferred.runner) { row.runner = inferred.runner; row.runnerInferred = true; }
    }
    lastEvent.set(entry.id, Date.parse(entry.ts) || now);
    if (entry.event === "tokens") {
      tokens.set(entry.id, entry.tokens);
    } else if (entry.event === "activity") {
      activity.set(entry.id, entry.activity);
    } else if (entry.event === "coverage") {
      // A short read never fails the leaf, so this event is the only record of it —
      // kept whole so the row can say what was missed, not just that something was.
      coverage.set(entry.id, {
        status: entry.status, required: entry.required, read: entry.read,
        missed: entry.missed, retried: entry.retried,
      });
    } else if (entry.state) {
      state.set(entry.id, entry.state);
      if (entry.state === "running") runningSince.set(entry.id, Date.parse(entry.ts) || now);
      if (entry.durationMs != null) durations.set(entry.id, entry.durationMs);
      if (entry.tokens) tokens.set(entry.id, entry.tokens);
      if (entry.numTurns != null) turns.set(entry.id, entry.numTurns);
    }
  }
  const tasks = roster.map(({ id, model, provider, runner, providerInferred, runnerInferred }) => {
    const st = state.get(id) || "pending";
    const last = lastEvent.get(id);
    return {
      id, model,
      ...(provider ? { provider } : {}), ...(runner ? { runner } : {}),
      ...(providerInferred ? { providerInferred: true } : {}),
      ...(runnerInferred ? { runnerInferred: true } : {}),
      state: st,
      durationMs: durations.get(id),
      startedMs: runningSince.get(id),
      tokens: tokens.get(id),
      numTurns: turns.get(id),
      activity: activity.get(id),
      coverage: coverage.get(id),
      lastEventMs: last,
      quietMs: st === "running" && last != null ? now - last : null,
    };
  });
  return { startedMs, enginePid, tasks };
}

// The one parser for the ids the engine mints: `X[i]` (a forEach clone), `X[i]~local`
// (a session of a manifest clone), `node~local` (a top-level manifest node's child).
// Parsed from the right because the engine composes them, and clones are never in
// manifest.tasks — so a clone's definition is its forEach parent's. `tasks` is the
// manifest's task list or a Map of it. kind: task | clone | container | child | unknown.
export function resolveTaskId(id, tasks) {
  const defs = tasks instanceof Map ? tasks : new Map((tasks || []).map((t) => [t.id, t]));
  if (defs.has(id)) return { kind: "task", def: defs.get(id), parent: null };
  const tilde = id.lastIndexOf("~");
  if (tilde > 0) {
    const node = id.slice(0, tilde);
    const owner = resolveTaskId(node, defs);
    const def = (owner.def?.child || []).find((c) => c.id === id.slice(tilde + 1));
    if (def && (owner.kind === "task" || owner.kind === "container")) {
      return {
        kind: "child", def, node,
        parent: owner.kind === "task" ? node : owner.parent,
        forEach: owner.kind === "container" ? owner.def : null,
        // a step with no local edges waits on what its node waits on
        upstream: [...(owner.def.after || [])],
      };
    }
  }
  // Guarded on the base being a task: an id that merely ends in [n] is not a clone.
  const clone = parseCloneId(id);
  if (clone && defs.has(clone.parent)) {
    const def = defs.get(clone.parent);
    return { kind: def.child ? "container" : "clone", def, parent: clone.parent, forEach: def, index: Number(clone.index) };
  }
  return { kind: "unknown", def: null, parent: null };
}

// running > failed > waiting on a limit > all done > under way > not started.
function rollupState(states) {
  if (states.some((s) => s === "running" || s === "retrying")) return "running";
  const bad = states.find((s) => /^failed|^blocked/.test(s));
  if (bad) return bad;
  const warn = states.find((s) => s === "rate-limited" || s === "quota");
  if (warn) return warn;
  if (states.every((s) => s === "ok" || s === "skipped")) return "ok";
  return states.some((s) => s !== "pending") ? "running" : "pending";
}

// Graph annotations from the manifest snapshot: after / kind / parent / depth,
// plus the wave grouping. Rows the log never mentioned (agentless nodes, a leaf
// that never started) are appended as pending so the graph is whole.
export function topology(tasks, manifest) {
  const defs = new Map();
  for (const t of manifest?.tasks || []) defs.set(t.id, t);
  const rows = tasks.map((t) => ({ ...t }));
  const present = new Set(rows.map((r) => r.id));
  for (const [id, d] of defs) {
    if (!present.has(id)) rows.push({ id, model: d.model || "", ...(d.provider ? { provider: d.provider } : {}), ...(d.runner ? { runner: d.runner } : {}), state: "pending", after: undefined });
  }
  const kindOf = (d) => (d.forEach ? "forEach" : d.child ? "manifest" : d.compute || d.integrate || !d.model ? "agentless" : "leaf");
  for (const r of rows) {
    if (r.id === DIGEST_ID) {
      r.kind = "digest";
      r.parent = null;
      continue; // its `after` is every other row, set once they are final
    }
    const t = resolveTaskId(r.id, defs);
    if (t.kind === "child") {
      r.kind = "child";
      r.parent = t.parent;
      r.after = t.def.after?.length ? t.def.after.map((a) => childId(t.node, a)) : t.upstream;
    } else if (t.kind === "clone" || t.kind === "container") {
      r.kind = t.kind;
      r.parent = t.parent;
      r.after = [...(t.def.after || [])];
      if (t.kind === "container") r.expanded = rows.some((x) => x.id.startsWith(`${r.id}~`));
    } else if (t.kind === "task") {
      r.kind = kindOf(t.def);
      r.parent = null;
      r.after = [...(t.def.after || [])];
    } else {
      // no manifest snapshot to resolve against: keep the id's own shape
      const tilde = r.id.lastIndexOf("~");
      r.kind = tilde > 0 ? "child" : "leaf";
      r.parent = tilde > 0 ? r.id.slice(0, tilde) : null;
      r.after = [];
    }
  }
  // An expanded forEach's members are its clones' sessions, its plain clones, and any
  // clone not yet expanded; a row after the forEach waits on each clone's last one.
  const sinks = new Map();
  for (const [id, d] of defs) {
    if (!d.forEach) continue;
    const members = rows.filter((r) => r.parent === id && !(r.kind === "container" && r.expanded));
    if (!members.length) continue;
    const dependedOn = new Set(members.flatMap((m) => m.after));
    sinks.set(id, members.filter((m) => !dependedOn.has(m.id)).map((m) => m.id));
    const row = rows.find((r) => r.id === id);
    // readRunLog defaults to pending: anything else is the engine's own record, which wins
    if (row && row.state === "pending") row.state = rollupState(members.map((m) => m.state));
  }
  // …every row outside that forEach, clones of a downstream forEach included
  for (const r of rows) if (r.kind !== "digest") r.after = r.after.flatMap((a) => (a !== r.parent && sinks.get(a)) || [a]);
  for (const r of rows) if (r.kind === "digest") r.after = rows.filter((x) => x.id !== DIGEST_ID).map((x) => x.id);
  const depth = waveDepths(rows, {
    afterOf: (r) => r.after,
    parentOf: (r) => r.parent && defs.get(r.parent)?.forEach && (r.kind === "clone" || r.kind === "child" || r.kind === "container")
      ? r.parent
      : undefined,
  });
  for (const r of rows) r.depth = depth.get(r.id);
  const waves = [];
  for (const r of rows) (waves[r.depth] ||= []).push(r.id);
  return { tasks: rows, waves: waves.map((w) => w || []) };
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// -> null when the dir has no run.log (not started, or not a run dir).
export function readRun(dir, { now = Date.now(), quietWarnMs = 60_000, heartbeatMs = 15_000 } = {}) {
  dir = resolve(dir);
  const logPath = join(dir, "run.log");
  if (!existsSync(logPath)) return null;
  const { startedMs, enginePid, tasks: logged } = readRunLog(readFileSync(logPath, "utf8"), { now });
  const manifest = readJson(join(dir, "manifest.json"));
  const { tasks, waves } = topology(logged, manifest);
  const { finishedMs, stoppedMs, abortedMs } = runLiveness(dir, { now, heartbeatMs });
  const byState = {};
  // an expanded clone container runs no session — its sessions are counted instead
  for (const t of tasks) if (!(t.kind === "container" && t.expanded)) byState[t.state] = (byState[t.state] || 0) + 1;
  const optional = (name) => (existsSync(join(dir, name)) ? join(dir, name) : null);
  return {
    dir,
    name: basename(dir),
    project: basename(dirname(dir)),
    startedMs,
    finishedMs,
    stoppedMs,
    abortedMs,
    enginePid,
    quietWarnMs,
    tasks,
    waves,
    totals: { byState },
    digestPath: optional("digest.md"),
    reportPath: optional("report.md"),
    // The long-form report a digest leaf may render itself. Distinct from
    // reportPath: this one is already HTML and is served raw, not through mdToHtml.
    reportHtmlPath: optional("report.html"),
    summaryPath: optional("summary.json"),
  };
}

// The raw run-directory keys, and nothing else. Grouping needs the FULL key set
// for its common-prefix derivation, but only the names  listRuns would stat and
// liveness-check every run in the estate to hand back the same strings.
export function projectKeys(home, { _readdir = readdirSync } = {}) {
  try { return _readdir(join(home, "runs")); } catch { return []; }
}

// Every run dir under <home>/runs/<project>/<run>/, newest run.log first.
// `active` = runLiveness reports neither a terminal summary nor a stale heartbeat.
// `aborted` = the engine went quiet (or never wrote a heartbeat at all) with no
// summary. `stopped` = a deliberate `swarm stop`, distinct from a plain finish.
export function listRuns(home, { now = Date.now(), heartbeatMs = 15_000, _readFile = readFileSync } = {}) {
  const runsRoot = join(home, "runs");
  const out = [];
  let projects = [];
  try { projects = readdirSync(runsRoot); } catch { return out; }
  for (const project of projects) {
    let runs = [];
    try { runs = readdirSync(join(runsRoot, project)); } catch { continue; }
    for (const name of runs) {
      const dir = join(runsRoot, project, name);
      const logPath = join(dir, "run.log");
      let logStat;
      try { logStat = statSync(logPath); } catch { continue; }
      const { finishedMs, stoppedMs, abortedMs } = runLiveness(dir, { now, heartbeatMs, _readFile });
      const finished = finishedMs != null || stoppedMs != null;
      const aborted = abortedMs != null;
      const active = !finished && !aborted;
      // Only live rows need startedMs for the sort below — reading it for a finished
      // run would defeat the mtime gate that lets runLiveness skip run.log entirely.
      const startedMs = active
        ? (lastRunStart(logPath, logStat.mtimeMs, logStat.size, _readFile).startedMs ?? logStat.mtimeMs)
        : null;
      out.push({ dir, project, name, mtimeMs: logStat.mtimeMs, startedMs, active, aborted, stopped: stoppedMs != null });
    }
  }
  // Live rows first, most recently DISPATCHED on top and staying there — sorting by
  // mtime instead would float whichever engine last appended an event, jumping rows
  // on every poll. Finished/stopped/aborted rows follow, by mtime as before.
  return out.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.active ? b.startedMs - a.startedMs : b.mtimeMs - a.mtimeMs;
  });
}

// The one liveness rule every reader shares. A run is:
//   - `stoppedMs`  — a terminal summary with `stopped: true` (checked before finished,
//                    so a stop is never mistaken for a plain finish)
//   - `finishedMs` — a terminal, non-stopped summary
//   - alive        — no trusted summary, and the heartbeat file is younger than
//                    `heartbeatMs * 3`
//   - `abortedMs`  — none of the above: the heartbeat (or, for a pre-heartbeat run,
//                    run.log itself) went quiet with no terminal record
// A recorded engine pid is NEVER consulted — that pid-reuse guess is the defect
// this predicate replaces. The mtime gate + memoised lastRunStart preserve
// listRuns' per-poll cost: a finished run's summary is trusted without touching
// run.log at all.
export function runLiveness(dir, { now = Date.now(), heartbeatMs = 15_000, _readFile = readFileSync } = {}) {
  dir = resolve(dir);
  const logPath = join(dir, "run.log");
  const summaryPath = join(dir, "summary.json");
  let logStat;
  try { logStat = statSync(logPath); } catch { return { finishedMs: null, stoppedMs: null, abortedMs: null }; }
  let summaryStat = null;
  try { summaryStat = statSync(summaryPath); } catch { /* never finished */ }

  let summary = null;
  if (summaryStat) {
    const gatedFinished = logStat.mtimeMs <= summaryStat.mtimeMs;
    if (gatedFinished) {
      summary = readJson(summaryPath);
    } else {
      // The log grew after the summary was written: a resume may have superseded it.
      const started = lastRunStart(logPath, logStat.mtimeMs, logStat.size, _readFile);
      let candidate = null;
      try { candidate = JSON.parse(_readFile(summaryPath, "utf8")); } catch { /* mid-write */ }
      const finishedMs = candidate?.finished ? Date.parse(candidate.finished) || null : null;
      if (!summarySuperseded(finishedMs, started.startedMs)) summary = candidate;
    }
  }
  if (summary?.finished) {
    const finishedMs = Date.parse(summary.finished) || null;
    return summary.stopped
      ? { finishedMs: null, stoppedMs: finishedMs, abortedMs: null }
      : { finishedMs, stoppedMs: null, abortedMs: null };
  }
  const hb = readHeartbeat(dir);
  if (hb && now - hb.mtimeMs < heartbeatMs * 3) return { finishedMs: null, stoppedMs: null, abortedMs: null };
  return { finishedMs: null, stoppedMs: null, abortedMs: hb ? hb.mtimeMs : logStat.mtimeMs };
}

// logPath -> { mtimeMs, size, pid, startedMs }. The last run-start's pid/ts can only
// change when the log is appended, so the mtime+size listRuns already has is a sound
// cache key. Unbounded by run count (entries are four fields); stale entries for
// deleted runs are inert.
const runStartCache = new Map();

// The engine pid and start ts from the LAST run-start line — the engine currently
// driving the run, and the ts summarySuperseded compares against. Only reached past
// the gate (an unfinished run, or one whose log outgrew its summary), but
// "unfinished" accumulates: every aborted run that never wrote a summary stays in
// the set forever. The dashboard polls listRuns, so an uncached read here is once
// per tick per such run — 521 logs / 39MB on one real estate. Hence the memo; pass
// mtimeMs to use it. A failed read is never memoised, so a transient error retries.
function lastRunStart(logPath, mtimeMs, size, readFile = readFileSync) {
  const hit = runStartCache.get(logPath);
  // Keyed on mtime AND size: mtimeMs has millisecond resolution, so an append landing
  // in the same tick as the cached stat would otherwise serve a stale entry — and a
  // resume appends a run-start with a NEW pid/ts, which is exactly the reaped-engine
  // misjudgment 0a01433 fixed. A resume always grows the file, so size closes it.
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return { pid: hit.pid, startedMs: hit.startedMs };
  let text;
  try { text = readFile(logPath, "utf8"); } catch { return { pid: null, startedMs: null }; }
  // Line-oriented, key-order independent: run.log is one JSON object per line, so
  // the last line naming a run-start IS the last run-start, whatever order its keys
  // are in — unlike a regex anchored on `"ts"` coming before `"event"`.
  let last = { pid: null, startedMs: null };
  for (const line of text.split("\n")) {
    if (!line.includes('"event":"run-start"')) continue;
    try {
      const e = JSON.parse(line);
      last = { pid: Number.isInteger(e.pid) ? e.pid : null, startedMs: Date.parse(e.ts) || null };
    } catch { /* torn tail write mid-run */ }
  }
  // Bounded rather than pruned: entries are four fields and are capped by run dirs the
  // daemon has seen, but a daemon runs for weeks — clearing wholesale costs one sweep.
  if (runStartCache.size > 10_000) runStartCache.clear();
  if (mtimeMs !== undefined) runStartCache.set(logPath, { mtimeMs, size, pid: last.pid, startedMs: last.startedMs });
  return last;
}

// A summary written before the run was restarted describes a dead engine's pass,
// not this one. Compared on the ENGINE'S OWN timestamps, never file mtimes: a touch
// of summary.json (restore, copy, AV scan) would otherwise mark a finished run
// superseded, permanently.
export function summarySuperseded(summaryFinishedMs, lastRunStartMs) {
  return summaryFinishedMs != null && lastRunStartMs != null && lastRunStartMs > summaryFinishedMs;
}

// Every leaf the engine ever spawned in this run dir, across every epoch of a resume
// (run-start does not clear them: an earlier engine's orphans are still the run's to reap).
// A leaf-settle closes the latest open spawn of its id. `reapFailed` is the ids any
// reap fell back on, so a stop can say whose descendants may remain.
export function readLeafRecords(dir) {
  const records = [];
  const reapFailed = [];
  let text;
  try { text = readFileSync(join(dir, "run.log"), "utf8"); } catch { return { records, reapFailed }; }
  for (const line of text.split("\n")) {
    if (!line.includes('"event":"leaf-') && !line.includes('"event":"reap-failed"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; } // torn tail write mid-run
    if (e?.event === "leaf-spawn" && Number.isInteger(e.pid) && Number.isFinite(e.startedMs)) {
      records.push({ id: e.id, pid: e.pid, startedMs: e.startedMs });
    } else if (e?.event === "leaf-settle") {
      const open = records.findLast((r) => r.id === e.id && r.settledMs === undefined);
      if (open) open.settledMs = e.settledMs;
    } else if (e?.event === "reap-failed") {
      for (const id of e.ids ?? []) if (!reapFailed.includes(id)) reapFailed.push(id);
    }
  }
  return { records, reapFailed };
}
