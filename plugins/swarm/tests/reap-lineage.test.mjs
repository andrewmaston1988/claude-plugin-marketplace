import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { reapLeaves, REAP_BUDGET_MS } from "../src/reap.mjs";
import { winHarness, winOpts } from "./helpers/win-reap.mjs";

// The Windows sweep kills a process only on proof of lineage: the root, a live descendant
// of it, or a process (or live child of one) the engine saw in the leaf's tree and recorded.
const leaf = (extra = {}) => ({ id: "a", pid: 100, startedMs: 1000, settledMs: 5000, ...extra });
const live = (pid) => ({ exitCode: null, signalCode: null, pid, kill() { this.killed = (this.killed ?? 0) + 1; } });

test("recorded orphans whose shell is gone are swept deepest first", () => {
  const h = winHarness([[300, 200, 1500], [400, 300, 1600]]);
  const r = reapLeaves([leaf({ tree: [{ pid: 300, createdMs: 1500 }, { pid: 400, createdMs: 1600 }] })], winOpts(h));
  deepEqual(h.killed, [400, 300]);
  equal(r.failure, null);
});

test("an orphan inside the window that was never recorded is left alone", () => {
  const h = winHarness([[300, 200, 1500], [301, 1, 2000]]);
  reapLeaves([leaf({ tree: [] })], winOpts(h));
  deepEqual(h.killed, []);
  reapLeaves([leaf()], winOpts(h));
  deepEqual(h.killed, [], "a record with no tree at all is the same");
});

test("a recorded pid now held by a process with a different creation time is spared", () => {
  const h = winHarness([[300, 200, 1700]]);
  reapLeaves([leaf({ tree: [{ pid: 300, createdMs: 1500 }] })], winOpts(h));
  deepEqual(h.killed, []);
});

test("a live child of a recorded process is killed when created after it, an older one is not", () => {
  const h = winHarness([[300, 200, 1500], [310, 300, 1600], [311, 300, 1400]]);
  reapLeaves([leaf({ tree: [{ pid: 300, createdMs: 1500 }] })], winOpts(h));
  deepEqual(h.killed.sort(), [300, 310], "311 predates its claimed parent, so that parent pid was reused");
});

test("a recorded process's later children and grandchildren are killed even after the leaf settled", () => {
  const h = winHarness([[300, 200, 1500], [320, 300, 9000], [321, 320, 9100]]);
  reapLeaves([leaf({ tree: [{ pid: 300, createdMs: 1500 }] })], winOpts(h));
  deepEqual(h.killed, [321, 320, 300]);
});

test("a recorded process created before the leaf's root exists is not pulled in by its pid alone", () => {
  const h = winHarness([[300, 4, 1500], [4, 1, 100]]);
  reapLeaves([leaf({ tree: [{ pid: 300, createdMs: 1400 }] })], winOpts(h));
  deepEqual(h.killed, []);
});

test("a window that carries an end stops at it even while the engine lives", () => {
  const h = winHarness([[100, 1, 1200], [500, 100, 6000], [501, 100, 3000]]);
  reapLeaves([{ id: "a", pid: 100, startedMs: 1000, endMs: 5000 }], winOpts(h, { engineAlive: true, now: 100_000 }));
  deepEqual(h.killed, [501, 100], "500 was born after the epoch's window closed");
});

test("a record already reaped is skipped without a listing", () => {
  const h = winHarness([[100, 1, 1200]]);
  reapLeaves([leaf({ reaped: true })], winOpts(h));
  equal(h.calls.length, 0);
});

test("a passed child the sweep did not kill is killed after a successful sweep", () => {
  const h = winHarness([[100, 1, 2500], [500, 100, 3000]]);
  const child = live(100);
  const r = reapLeaves([leaf()], winOpts(h, { children: new Map([["a", child]]) }));
  deepEqual(h.killed, [], "the root was born more than a second after startedMs");
  equal(child.killed, 1);
  equal(r.failure, null);
});

test("a passed child the sweep did kill is not killed twice", () => {
  const h = winHarness([[100, 1, 1200]]);
  const child = live(100);
  reapLeaves([leaf()], winOpts(h, { children: new Map([["a", child]]) }));
  deepEqual(h.killed, [100]);
  equal(child.killed, undefined);
});

test("killFirst ends the live child before the listing starts", () => {
  const events = [];
  const child = { exitCode: null, signalCode: null, pid: 100, kill: () => events.push("kill") };
  const h = winHarness([], { listing: () => { events.push("list"); return { status: 0, stdout: "100 1 1200\n" }; } });
  reapLeaves([leaf()], winOpts(h, { children: new Map([["a", child]]), killFirst: true }));
  equal(events[0], "kill");
  ok(events.includes("list"), "the sweep still runs afterwards");
});

test("the live-stop budget covers every shell x the timeout x both reaps of a stop, plus taskkill time", () => {
  ok(REAP_BUDGET_MS >= 2 * 10_000 * 2 + 5_000, String(REAP_BUDGET_MS));
});

test("a sweep's kills draw on the same budget the stop waits out", () => {
  const h = winHarness([[100, 1, 1200], [300, 100, 1500], [400, 100, 1600]]);
  let reads = 0;
  const clock = () => (reads++ === 0 ? 1_000_000 : 1_000_000 + REAP_BUDGET_MS);
  const taskkillTimeouts = [];
  const spawnSync = (cmd, args, o) => {
    if (cmd === "taskkill") taskkillTimeouts.push(o?.timeout);
    return h.spawnSync(cmd, args, o);
  };
  const r = reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], winOpts(h, { spawnSync, clock }));
  deepEqual(taskkillTimeouts, [], "no kill is attempted past the deadline");
  deepEqual(r.failure?.ids, ["a"]);
  ok(/sweep deadline/.test(r.failure?.reason), r.failure?.reason);
});

test("a taskkill that is denied leaves the leaf unreaped and names it in a failure", () => {
  const h = winHarness([[100, 1, 1200], [300, 100, 1500]]);
  const denied = (cmd, args) => (cmd === "taskkill" ? { status: 1, error: undefined } : h.spawnSync(cmd, args));
  const r = reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], winOpts(h, { spawnSync: denied }));
  deepEqual(r.failure?.ids, ["a"]);
  ok(/taskkill/.test(r.failure?.reason), r.failure?.reason);
});

test("a taskkill that finds the process already gone counts as killed", () => {
  const h = winHarness([[100, 1, 1200]]);
  const gone = (cmd, args) => (cmd === "taskkill" ? { status: 128 } : h.spawnSync(cmd, args));
  const r = reapLeaves([{ id: "a", pid: 100, startedMs: 1000, settledMs: 5000 }], winOpts(h, { spawnSync: gone }));
  equal(r.failure, null);
  deepEqual(r.killed.map((k) => k.pid), [100]);
});
