// Reap every process a leaf started. A bare child.kill() ends one process and leaves its
// tree running; taskkill /T misses a tree whose middle process has already exited. The
// run log records each leaf's pid and lifetime, so the tree is rebuilt from those.
//
// Windows: one process listing; Win32_Process keeps a dead parent's pid in
// ParentProcessId, so an orphaned subtree still names the shell that spawned it.
// POSIX: leaves spawn detached, so a leaf is its own process group and the group dies.
// Every kill is bounded by a time window, so a recycled pid cannot pull in a stranger.
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { appendRunLog } from "./runlog-append.mjs";

const LISTING_TIMEOUT_MS = 10_000;
// The longest a reap can hold an engine, for a stop that waits on one.
export const REAP_BUDGET_MS = LISTING_TIMEOUT_MS;
const KILL_TIMEOUT_MS = 5000;
const ROOT_BIRTH_SLACK_MS = 1000;
const POSIX_LSTART_SLACK_MS = 5000; // whole seconds, and boot-time arithmetic drifts a second or two under WSL
const LISTING_SCRIPT = "Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";

// The end of a leaf's lifetime. A settled leaf has it on record. An unsettled one runs to
// now while its engine lives; a dead engine can have died up to one heartbeat after its
// last beat, so two intervals past it is the latest anything of the leaf's could have started.
function windowEnd(record, { now, engineAlive, lastBeatMs, heartbeatMs }) {
  if (record.settledMs != null) return record.settledMs;
  if (engineAlive || lastBeatMs == null) return now;
  return lastBeatMs + 2 * heartbeatMs;
}

function parseListing(text) {
  const procs = new Map();
  for (const line of String(text ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), created: Number(m[3]) });
  }
  return procs;
}

function listProcesses(spawnSync) {
  let lastError = "no PowerShell found";
  for (const shell of ["powershell", "pwsh"]) {
    let r;
    try {
      r = spawnSync(shell, ["-NoProfile", "-NonInteractive", "-Command", LISTING_SCRIPT], {
        encoding: "utf8", windowsHide: true, timeout: LISTING_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
      });
    } catch (e) { lastError = `${shell}: ${e.message}`; continue; }
    if (r?.error) { lastError = `${shell}: ${r.error.code ?? r.error.message}`; continue; }
    if (r?.status !== 0) { lastError = `${shell} exited ${r?.status}`; continue; }
    return { procs: parseListing(r.stdout) };
  }
  return { error: lastError };
}

// Which listed processes belong to this leaf. A process is the leaf's when it is the leaf
// itself (born within a second of the spawn), a child of a kept process, or an orphan whose
// parent is gone — and, for the root's children and orphans, born inside the leaf's lifetime.
// A parent that is alive but younger than its child is a recycled pid: the parent is dead.
function keptFor(record, procs, end) {
  const kept = new Map(); // pid -> depth
  const root = procs.get(record.pid);
  if (root && root.created >= record.startedMs && root.created <= record.startedMs + ROOT_BIRTH_SLACK_MS) kept.set(root.pid, 0);
  const inWindow = (p) => p.created >= record.startedMs && p.created <= end;
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs.values()) {
      // The root is the leaf only if it was born with it; a recycled pid is a stranger, orphan or not.
      if (kept.has(p.pid) || p.pid === record.pid) continue;
      const parent = procs.get(p.ppid);
      const parentAlive = parent !== undefined && parent.created <= p.created;
      let depth = null;
      if (!parentAlive) { if (inWindow(p)) depth = 1; }
      else if (kept.has(parent.pid)) {
        if (parent.pid !== record.pid || inWindow(p)) depth = kept.get(parent.pid) + 1;
      }
      if (depth !== null) { kept.set(p.pid, depth); grew = true; }
    }
  }
  return kept;
}

function reapWindows(records, { spawnSync, protect, ...win }) {
  const listing = listProcesses(spawnSync);
  if (listing.error) return { failure: listing.error };
  const doomed = new Map(); // pid -> { id, depth }
  for (const record of records) {
    const kept = keptFor(record, listing.procs, windowEnd(record, win));
    for (const [pid, depth] of kept) {
      if (protect.includes(pid)) continue;
      if (!doomed.has(pid) || doomed.get(pid).depth < depth) doomed.set(pid, { id: record.id, depth });
    }
  }
  const killed = [];
  for (const [pid, { id }] of [...doomed].sort((a, b) => b[1].depth - a[1].depth)) {
    try { spawnSync("taskkill", ["/PID", String(pid), "/F"], { stdio: "ignore", windowsHide: true, timeout: KILL_TIMEOUT_MS }); } catch { /* best effort */ }
    killed.push({ id, pid });
  }
  return { killed };
}

// ps prints lstart as "Sat Nov 29 12:34:56 2026" in local time; V8 parses that form.
function reapGroups(records, { spawnSync, kill, protect, ...win }) {
  const killed = [];
  for (const record of records) {
    if (protect.includes(record.pid)) continue;
    const r = spawnSync("ps", ["-o", "pid=,lstart=", "-g", String(record.pid)], { encoding: "utf8", timeout: LISTING_TIMEOUT_MS });
    if (r?.error || r?.status === null) return { failure: `ps: ${r?.error?.code ?? r?.error?.message ?? "timed out"}` };
    const end = windowEnd(record, win);
    const insideWindow = String(r.stdout ?? "").split("\n").some((line) => {
      const m = /^\s*\d+\s+(.+?)\s*$/.exec(line);
      const startedMs = m ? Date.parse(m[1]) : NaN;
      return startedMs >= record.startedMs - POSIX_LSTART_SLACK_MS && startedMs <= end;
    });
    if (!insideWindow) continue;
    try { kill(-record.pid, "SIGKILL"); } catch { /* already gone */ }
    killed.push({ id: record.id, pid: record.pid });
  }
  return { killed };
}

// records: [{ id, pid, startedMs, settledMs? }]. children: id -> live ChildProcess, the
// fallback when the sweep cannot run (and the only route for a child that has no pid).
// Returns { killed: [{ id, pid }], failure: null | { reason, ids } }.
export function reapLeaves(records, {
  platform = process.platform, spawnSync = nodeSpawnSync, kill = process.kill.bind(process),
  now = Date.now(), engineAlive = true, lastBeatMs = null, heartbeatMs = 15_000,
  children = new Map(), protect = [process.pid, process.ppid],
} = {}) {
  const win = { now, engineAlive, lastBeatMs, heartbeatMs };
  const killLive = (id) => {
    const child = children.get(id);
    if (child && child.exitCode === null && child.signalCode === null) { try { child.kill(); } catch { /* already gone */ } }
  };
  const recorded = new Set(records.map((r) => r.id));
  for (const id of children.keys()) if (!recorded.has(id)) killLive(id);
  if (records.length === 0) return { killed: [], failure: null };
  const run = platform === "win32" ? reapWindows : reapGroups;
  const result = run(records, { spawnSync, kill, protect, ...win });
  if (!result.failure) return { killed: result.killed, failure: null };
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
