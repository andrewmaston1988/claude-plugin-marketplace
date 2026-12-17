import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { reapLeaves } from "../src/reap.mjs";
import { winHarness, winOpts } from "./helpers/win-reap.mjs";

const opts = winOpts;

test("an orphaned tree whose shell is gone is swept deepest first", () => {
  // leaf 100 started at 1000; its shell 200 exited; 300 and 400 were recorded while the leaf lived
  const h = winHarness([[300, 200, 1500], [400, 300, 1600], [999, 1, 50]]);
  const r = reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000, tree: [{ pid: 300, createdMs: 1500 }, { pid: 400, createdMs: 1600 }] }], opts(h));
  deepEqual(h.killed, [400, 300]);
  deepEqual(r.killed.map((k) => k.pid), [400, 300]);
  equal(r.failure, null);
});

test("a process created before the leaf started, or outside its tree, is never killed", () => {
  const h = winHarness([
    [300, 200, 500],      // orphan, but older than the leaf
    [301, 4, 1500],       // alive parent 4 that is not in the tree
    [4, 1, 100],
    [400, 300, 1600],     // child of the old orphan: parent alive and not kept
  ]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], opts(h));
  deepEqual(h.killed, []);
});

test("a root pid now held by a process created more than 1s after startedMs is spared, and so is its subtree", () => {
  const h = winHarness([[100, 1, 2500], [500, 100, 3000], [600, 500, 3100]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 9000 }], opts(h));
  deepEqual(h.killed, []);
});

test("the root is killed when it is the leaf itself, created inside its first second", () => {
  const h = winHarness([[100, 1, 1400], [500, 100, 3000]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 9000 }], opts(h));
  deepEqual(h.killed, [500, 100]);
});

test("a child of the root created after the leaf's settledMs is not killed", () => {
  const h = winHarness([[100, 1, 1200], [500, 100, 4000], [501, 100, 6000], [600, 501, 6100]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], opts(h));
  deepEqual(h.killed, [500, 100], "501 was born after the leaf exited; its child is not the leaf's either");
});

test("a dead engine's unsettled leaf ends its window two heartbeats after the last beat", () => {
  const h = winHarness([[100, 1, 1200], [300, 100, 11_000], [301, 100, 12_500]]);
  reapLeaves(
    [{ id: "a", pid: 100, startedMs: 1000 }],
    opts(h, { engineAlive: false, lastBeatMs: 10_000, heartbeatMs: 1000 }),
  );
  deepEqual(h.killed, [300, 100], "11000 is inside (10000 + 2*1000); 12500 is after it");
});

test("a live engine's unsettled leaf runs its window up to now", () => {
  const h = winHarness([[100, 1, 1200], [300, 100, 99_000], [301, 100, 100_500]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000 }], opts(h, { engineAlive: true }));
  deepEqual(h.killed, [300, 100]);
});

test("a descendant created before its alive parent (a reused pid) outside the window is spared", () => {
  const h = winHarness([[100, 1, 1100], [500, 100, 2000], [600, 500, 800]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], opts(h));
  deepEqual(h.killed, [500, 100]);
});

test("the engine and its parent are never killed, even inside a window", () => {
  const h = winHarness([[300, 200, 1500], [301, 200, 1600]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000, tree: [{ pid: 300, createdMs: 1500 }, { pid: 301, createdMs: 1600 }] }], opts(h, { protect: [301] }));
  deepEqual(h.killed, [300]);
});

test("three records cost exactly one process listing", () => {
  const h = winHarness([[300, 200, 1500], [310, 210, 2500], [320, 220, 3500]]);
  reapLeaves([
    { id: "a", pid: 100, startedMs: 1000, settledMs: 2000, tree: [{ pid: 300, createdMs: 1500 }] },
    { id: "b", pid: 101, startedMs: 2000, settledMs: 3000, tree: [{ pid: 310, createdMs: 2500 }] },
    { id: "c", pid: 102, startedMs: 3000, settledMs: 4000, tree: [{ pid: 320, createdMs: 3500 }] },
  ], opts(h));
  equal(h.listings().length, 1);
  deepEqual(h.killed.sort(), [300, 310, 320]);
});

test("no records means no listing at all", () => {
  const h = winHarness([]);
  reapLeaves([], opts(h));
  equal(h.calls.length, 0);
});

test("a failed listing falls back to child.kill() for live children and reports the leaves", () => {
  const h = winHarness([], { listing: () => ({ error: Object.assign(new Error("spawnSync powershell ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null }) });
  let killedA = 0;
  let killedB = 0;
  const children = new Map([
    ["a", { exitCode: null, signalCode: null, kill: () => { killedA++; } }],
    ["b", { exitCode: 0, signalCode: null, kill: () => { killedB++; } }],
  ]);
  const r = reapLeaves(
    [{ id: "a", pid: 100, startedMs: 1000 }, { id: "b", pid: 101, startedMs: 1000 }],
    opts(h, { children }),
  );
  equal(killedA, 1);
  equal(killedB, 0, "an exited child is not signalled");
  deepEqual(r.failure.ids, ["a", "b"]);
  ok(/ETIMEDOUT/.test(r.failure.reason), r.failure.reason);
  equal(h.calls.filter((c) => c.cmd === "taskkill").length, 0);
});

test("the listing is bounded at 10s and tries pwsh when powershell is absent", () => {
  const seen = [];
  const h = winHarness([], {
    listing: (cmd) => {
      seen.push(cmd);
      return cmd === "powershell" ? { error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }), status: null } : { status: 0, stdout: "300 200 1500\n" };
    },
  });
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000, tree: [{ pid: 300, createdMs: 1500 }] }], opts(h));
  deepEqual(seen, ["powershell", "pwsh"]);
  deepEqual(h.killed, [300]);
  const ps = h.calls.find((c) => c.cmd === "powershell");
  equal(ps.args.includes("-Command"), true);
});

test("the listing call carries a 20 second timeout", () => {
  let timeout;
  const h = winHarness([], { listing: (cmd, args) => ({ status: 0, stdout: "" }) });
  const spawnSync = (cmd, args, o) => { if (cmd !== "taskkill") timeout = o.timeout; return h.spawnSync(cmd, args, o); };
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], { ...opts(h), spawnSync });
  equal(timeout, 20_000);
});

// ── POSIX ────────────────────────────────────────────────────────────────────
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const p2 = (n) => String(n).padStart(2, "0");
const lstart = (ms) => {
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())} ${d.getFullYear()}`;
};

function posixHarness(groups) {
  const psCalls = [];
  const signals = [];
  const spawnSync = (cmd, args) => {
    psCalls.push({ cmd, args });
    const ids = String(args[args.indexOf("-g") + 1]).split(",").map(Number);
    const rows = ids.flatMap((pgid) => (groups[pgid] ?? []).map(([pid, ms]) => `${pid} ${pgid} ${lstart(ms)}`));
    return rows.length ? { status: 0, stdout: rows.join("\n") } : { status: 1, stdout: "" };
  };
  const kill = (pid, sig) => { signals.push([pid, sig]); };
  return { spawnSync, kill, psCalls, signals };
}
const T0 = Date.UTC(2026, 10, 29, 12, 0, 0);
const posixOpts = (h, extra = {}) => ({ platform: "linux", spawnSync: h.spawnSync, kill: h.kill, now: T0 + 60_000, protect: [], ...extra });

test("POSIX: the group is killed when a member started inside the leaf's window", () => {
  const h = posixHarness({ 100: [[100, T0 + 1000], [250, T0 + 5000]] });
  const r = reapLeaves([{ id: "a", pid: 100, startedMs: T0 + 900, settledMs: T0 + 20_000 }], posixOpts(h));
  deepEqual(h.signals, [[-100, "SIGKILL"]]);
  deepEqual(r.killed.map((k) => k.id), ["a"]);
  deepEqual(h.psCalls[0].args, ["-o", "pid=,pgid=,lstart=", "-g", "100"]);
});

test("POSIX: a sweep lists every group in one ps call", () => {
  const h = posixHarness({ 100: [[100, T0 + 1000]], 101: [[101, T0 + 1000]], 102: [[102, T0 + 1000]] });
  const records = ["a", "b", "c"].map((id, i) => ({ id, pid: 100 + i, startedMs: T0, settledMs: T0 + 20_000 }));
  const r = reapLeaves(records, posixOpts(h));
  equal(h.psCalls.length, 1, "one listing for the whole sweep");
  deepEqual(h.psCalls[0].args, ["-o", "pid=,pgid=,lstart=", "-g", "100,101,102"]);
  deepEqual(h.signals.map(([pid]) => pid), [-100, -101, -102]);
  equal(r.killed.length, 3);
});

test("POSIX: an empty group gets no signal", () => {
  const h = posixHarness({});
  reapLeaves([{ id: "a", pid: 100, startedMs: T0, settledMs: T0 + 20_000 }], posixOpts(h));
  deepEqual(h.signals, []);
});

test("POSIX: a recycled group (members born after the window) gets no signal", () => {
  const h = posixHarness({ 100: [[100, T0 + 50_000]] });
  reapLeaves([{ id: "a", pid: 100, startedMs: T0, settledMs: T0 + 20_000 }], posixOpts(h));
  deepEqual(h.signals, []);
});

// ps derives lstart from boot time plus ticks, which runs a second or two behind the wall
// clock under WSL and other VMs: a member really started after startedMs can print before it.
test("POSIX: an lstart a few seconds before startedMs still counts, ten seconds before does not", () => {
  const skewed = posixHarness({ 100: [[100, T0 - 3000]] });
  reapLeaves([{ id: "a", pid: 100, startedMs: T0, settledMs: T0 + 20_000 }], posixOpts(skewed));
  deepEqual(skewed.signals, [[-100, "SIGKILL"]], "3s of clock skew is tolerated");
  const old = posixHarness({ 100: [[100, T0 - 10_000]] });
  reapLeaves([{ id: "a", pid: 100, startedMs: T0, settledMs: T0 + 20_000 }], posixOpts(old));
  deepEqual(old.signals, [], "10s older is a different group");
});

test("POSIX: a group of members older than the leaf gets no signal", () => {
  const h = posixHarness({ 100: [[100, T0 - 600_000]] });
  reapLeaves([{ id: "a", pid: 100, startedMs: T0, settledMs: T0 + 20_000 }], posixOpts(h));
  deepEqual(h.signals, []);
});

test("POSIX: a dead engine's unsettled leaf is bounded by two heartbeats after the last beat", () => {
  const live = posixHarness({ 100: [[100, T0 + 11_000]] });
  reapLeaves([{ id: "a", pid: 100, startedMs: T0 }], posixOpts(live, { engineAlive: false, lastBeatMs: T0 + 10_000, heartbeatMs: 1000 }));
  deepEqual(live.signals, [[-100, "SIGKILL"]], "inside the window");
  const late = posixHarness({ 100: [[100, T0 + 13_000]] });
  reapLeaves([{ id: "a", pid: 100, startedMs: T0 }], posixOpts(late, { engineAlive: false, lastBeatMs: T0 + 10_000, heartbeatMs: 1000 }));
  deepEqual(late.signals, [], "created after the window");
});

test("POSIX: a failed ps falls back to child.kill() and reports the leaf", () => {
  const spawnSync = () => ({ error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }), status: null });
  let killed = 0;
  const children = new Map([["a", { exitCode: null, signalCode: null, kill: () => { killed++; } }]]);
  const r = reapLeaves([{ id: "a", pid: 100, startedMs: T0 }], { platform: "linux", spawnSync, kill: () => {}, now: T0, protect: [], children });
  equal(killed, 1);
  deepEqual(r.failure.ids, ["a"]);
});

test("a live child with no recorded pid is simply killed", () => {
  let killed = 0;
  const children = new Map([["a", { exitCode: null, signalCode: null, kill: () => { killed++; } }]]);
  const r = reapLeaves([], { platform: "win32", spawnSync: () => { throw new Error("no listing for zero records"); }, children, protect: [] });
  equal(killed, 1);
  equal(r.failure, null);
});
