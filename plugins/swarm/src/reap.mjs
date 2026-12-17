// Reaps every process a leaf started. Windows kills only on proof of lineage: the root, its live
// descendants, processes the heartbeat recorded in the leaf's tree, or a process in the leaf's
// window whose environment carries the leaf's marker; a bare orphan is left alone.
// A leaf's window is always bounded: its settle, else its epoch's end, else the last beat plus two.
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { appendRunLog } from "./runlog-append.mjs";
import { LISTING_TIMEOUT_MS, listProcesses, readLeafEnvs } from "./process-listing.mjs";

const KILL_TIMEOUT_MS = 5000;
const TASKKILL_NOT_FOUND = 128; // the process is already gone
const REAPS_PER_STOP = 2; // requestStop reaps, then the scheduler's finally does
// One reap takes at most a process listing and an environment read, each with the listing budget
// shared across its shells, plus one kill; the deadline below enforces that, so extra records
// draw on it rather than lengthening the wait. A stop reaps twice.
const REAP_DEADLINE_MS = 2 * LISTING_TIMEOUT_MS + KILL_TIMEOUT_MS;
export const REAP_BUDGET_MS = REAP_DEADLINE_MS * REAPS_PER_STOP;
const ROOT_BIRTH_SLACK_MS = 1000;
const POSIX_LSTART_SLACK_MS = 5000; // whole seconds, and boot-time arithmetic drifts a second or two under WSL

// The end of a leaf's lifetime. A settled leaf has it on record, and an earlier epoch's leaf
// carries the end its epoch gave it. Otherwise it runs to now while its engine lives; a dead
// engine can have died up to one heartbeat after its last beat, so two intervals past it is
// the latest anything of the leaf's could have started.
function windowEnd(record, { now, engineAlive, lastBeatMs, heartbeatMs }) {
  if (record.settledMs != null) return record.settledMs;
  if (record.endMs != null) return record.endMs;
  if (engineAlive || lastBeatMs == null) return now;
  return lastBeatMs + 2 * heartbeatMs;
}

// Which listed processes belong to this leaf, with their depth below it: the root, a live
// descendant born in the window by an unbroken parent chain, a recorded process, or one whose
// environment `marked` it. A parent younger than its child is a recycled pid. No proof, not kept.
function keptFor(record, procs, end, marked = []) {
  const via = new Map(); // pid -> "root" | "chain" | "lineage"
  for (const pid of marked) via.set(pid, "lineage");
  const root = procs.get(record.pid);
  if (root && root.created >= record.startedMs && root.created <= record.startedMs + ROOT_BIRTH_SLACK_MS) via.set(root.pid, "root");
  const recorded = new Map((record.tree ?? []).map((t) => [t.pid, t.createdMs]));
  const inWindow = (p) => p.created >= record.startedMs && p.created <= end;
  const liveParent = (p) => { const parent = procs.get(p.ppid); return parent && parent.created <= p.created ? parent : null; };
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs.values()) {
      if (via.has(p.pid) || p.pid === record.pid) continue;
      const parentVia = via.get(liveParent(p)?.pid);
      let how = null;
      if (recorded.get(p.pid) === p.created || parentVia === "lineage") how = "lineage";
      else if (parentVia && inWindow(p)) how = "chain";
      if (how) { via.set(p.pid, how); grew = true; }
    }
  }
  const depth = new Map();
  const depthOf = (p) => {
    if (depth.has(p.pid)) return depth.get(p.pid);
    depth.set(p.pid, 1); // a cycle of equal creation times settles at 1
    const parent = liveParent(p);
    const d = via.get(p.pid) === "root" ? 0 : parent && via.has(parent.pid) ? depthOf(parent) + 1 : 1;
    depth.set(p.pid, d);
    return d;
  };
  for (const pid of via.keys()) depthOf(procs.get(pid));
  return depth;
}

// A nested swarm shares an inherited CORRELATION_ID with everything around it, `swarm stop`
// included. Walking up through live parents (a parent younger than its child is a recycled
// pid, a broken link), a process that reaches one born before the leaf was started by a
// stranger. A leaf's orphan reaches a dead parent or the leaf's own subtree first.
function startedBeforeLeaf(p, procs, startedMs) {
  const seen = new Set([p.pid]);
  for (let cur = p; ;) {
    const parent = procs.get(cur.ppid);
    if (!parent || parent.created > cur.created || seen.has(parent.pid)) return false;
    if (parent.created < startedMs) return true;
    seen.add(parent.pid);
    cur = parent;
  }
}

// The environment marker: every leaf is spawned with SWARM_LEAF=1 and its CORRELATION_ID, and
// every descendant inherits both. Only a process born inside the leaf's window that the chain
// rules did not already keep is read, in one call for all records. A process whose environment
// cannot be read, or a reader that fails, proves nothing. Returns [record, marked pids] pairs.
function markedByEnvironment(records, procs, protect, win, spawnSync) {
  const plans = records.map((record) => {
    const end = windowEnd(record, win);
    const kept = keptFor(record, procs, end);
    const candidates = record.corr ? [...procs.values()].filter((p) => p.created >= record.startedMs && p.created <= end && !kept.has(p.pid) && !protect.includes(p.pid) && !startedBeforeLeaf(p, procs, record.startedMs)) : [];
    return { record, end, candidates };
  });
  const asked = [...new Set(plans.flatMap((p) => p.candidates.map((c) => c.pid)))];
  const envs = asked.length ? (readLeafEnvs(asked, spawnSync).envs ?? new Map()) : new Map();
  return plans.map(({ record, end, candidates }) => {
    const marked = candidates.filter((c) => { const e = envs.get(c.pid); return e?.leaf === "1" && e.corr === record.corr; }).map((c) => c.pid);
    return { record, end, marked };
  });
}

function reapWindows(records, { spawnSync, protect, remaining, ...win }) {
  const listing = listProcesses(spawnSync);
  if (listing.error) return { failure: listing.error };
  const doomed = new Map(); // pid -> { id, depth }
  for (const { record, end, marked } of markedByEnvironment(records, listing.procs, protect, win, spawnSync)) {
    for (const [pid, depth] of keptFor(record, listing.procs, end, marked)) {
      if (protect.includes(pid)) continue;
      if (!doomed.has(pid) || doomed.get(pid).depth < depth) doomed.set(pid, { id: record.id, depth });
    }
  }
  const killed = [];
  const survivors = new Map(); // id -> first taskkill refusal
  for (const [pid, { id }] of [...doomed].sort((a, b) => b[1].depth - a[1].depth)) {
    const budget = remaining();
    if (budget <= 0) {
      // The wait is bounded: a kill the deadline no longer covers is left to the live child.
      if (!survivors.has(id)) survivors.set(id, `taskkill pid ${pid}: sweep deadline reached`);
      continue;
    }
    let r;
    try { r = spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore", windowsHide: true, timeout: Math.min(KILL_TIMEOUT_MS, budget) }); } catch (error) { r = { error }; }
    if (r?.status === 0 || r?.status === TASKKILL_NOT_FOUND) killed.push({ id, pid });
    else if (!survivors.has(id)) survivors.set(id, `taskkill pid ${pid}: ${r?.error?.code ?? r?.error?.message ?? `exit ${r?.status}`}`);
  }
  return { killed, survivors };
}

// One ps lists every group a reap covers, so the listing budget is spent once however many
// leaves there are. ps prints lstart as "Sat Nov 29 12:34:56 2026" in local time; V8 parses it.
function reapGroups(records, { spawnSync, kill, protect, remaining, ...win }) {
  const killed = [];
  const pending = records.filter((record) => !protect.includes(record.pid));
  if (!pending.length) return { killed };
  const budget = remaining();
  if (budget <= 0) return { failure: "ps: sweep deadline reached" };
  const groups = [...new Set(pending.map((record) => record.pid))];
  const r = spawnSync("ps", ["-o", "pid=,pgid=,lstart=", "-g", groups.join(",")], { encoding: "utf8", timeout: Math.min(LISTING_TIMEOUT_MS, budget) });
  if (r?.error || r?.status === null) return { failure: `ps: ${r?.error?.code ?? r?.error?.message ?? "timed out"}` };
  const starts = new Map(); // pgid -> the lstart spellings ps printed for its members
  for (const line of String(r.stdout ?? "").split("\n")) {
    const m = /^\s*\d+\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const group = starts.get(Number(m[1])) ?? [];
    group.push(m[2]);
    starts.set(Number(m[1]), group);
  }
  for (const record of pending) {
    const end = windowEnd(record, win);
    const insideWindow = (starts.get(record.pid) ?? []).some((stamp) => {
      const startedMs = Date.parse(stamp);
      return startedMs >= record.startedMs - POSIX_LSTART_SLACK_MS && startedMs <= end;
    });
    if (!insideWindow) continue;
    try { kill(-record.pid, "SIGKILL"); } catch { /* already gone */ }
    killed.push({ id: record.id, pid: record.pid });
  }
  return { killed };
}

// records: [{ id, pid, startedMs, settledMs?, endMs?, tree?, reaped? }]; a reaped record was
// swept at an earlier run end and is skipped. children: id -> live ChildProcess, the fallback
// when the sweep cannot run and the way to end a child the sweep missed. killFirst ends the
// live children before any listing, for a kill that is relieving memory. Returns { killed: [{ id, pid }], failure: null | { reason, ids } }.
export function reapLeaves(records, {
  platform = process.platform, spawnSync = nodeSpawnSync, kill = process.kill.bind(process),
  now = Date.now(), clock = Date.now, engineAlive = true, lastBeatMs = null, heartbeatMs = 15_000,
  children = new Map(), protect = [process.pid, process.ppid], killFirst = false,
} = {}) {
  records = records.filter((r) => !r.reaped);
  const win = { now, engineAlive, lastBeatMs, heartbeatMs };
  const killLive = (id) => {
    const child = children.get(id);
    if (child && child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch { /* already gone */ } }
  };
  const recorded = new Set(records.map((r) => r.id));
  for (const id of children.keys()) if (!recorded.has(id)) killLive(id);
  if (killFirst) for (const id of children.keys()) killLive(id);
  if (records.length === 0) return { killed: [], failure: null };
  const deadline = clock() + REAP_DEADLINE_MS;
  const remaining = () => deadline - clock();
  const run = platform === "win32" ? reapWindows : reapGroups;
  const result = run(records, { spawnSync, kill, protect, remaining, ...win });
  if (result.survivors?.size) {
    // A leaf whose descendant survived is not swept: its live child still ends, and the leaf is named.
    for (const id of result.survivors.keys()) killLive(id);
    return { killed: result.killed, failure: { reason: [...result.survivors.values()].join("; "), ids: [...result.survivors.keys()] } };
  }
  if (!result.failure) {
    // A sweep that misses the root (born late, or its group out of window) is no kill of the child.
    for (const [id, child] of children) if (!result.killed.some((k) => k.pid === child.pid)) killLive(id);
    return { killed: result.killed, failure: null };
  }
  for (const id of recorded) killLive(id);
  return { killed: [], failure: { reason: result.failure, ids: [...recorded] } };
}

// What an operator is told when the sweep could not run. Reason is absent when it is read
// back from the run log (a stop of a live engine only sees the ids).
export function fallbackWarning(ids, reason) {
  return `⚠ reap fell back to killing the leaf process only${reason ? ` (${reason})` : ""}; descendants may remain for: ${ids.join(", ")}`;
}

// One reap, with its failure on the record. A fallback leaves descendants that no later
// reap can see, so the run log names the leaves; `swarm stop` reads it back to the operator.
export function reapAndLog(io, resultsDir, records, opts = {}) {
  const result = io.reap(records, opts);
  if (result?.failure) {
    appendRunLog(resultsDir, { ts: new Date().toISOString(), event: "reap-failed", reason: result.failure.reason, ids: result.failure.ids });
  }
  return result;
}
