import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { rmSync, readFileSync, writeFileSync, appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { runPlan } from "../src/scheduler.mjs";
import { writeSummary, stopPath } from "../src/results.mjs";
import { CFG, tmp, task, plan, fakeSpawnFactory, makeIo } from "./helpers/scheduler-fixtures.mjs";

const logOf = (p) => readFileSync(join(p.resultsDir, "run.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const slow = () => ({ delayMs: 10_000, output: "x" });
const fast = () => ({ delayMs: 5, output: "x" });

// An io whose reap ends the children it is handed (as the fallback does) and counts any
// child.kill() that arrives from OUTSIDE a reap — the bare kill this change removes.
function guardedIo(spawn, over = {}) {
  const state = { bare: 0, inReap: false };
  const io = makeIo((cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    const kill = child.kill;
    child.kill = () => { if (!state.inReap) state.bare++; kill(); };
    return child;
  }, over);
  const stub = io.reap;
  io.reap = (records, opts) => { state.inReap = true; try { return stub(records, opts); } finally { state.inReap = false; } };
  return { io, state };
}

test("a stop reaps every live leaf's open record with its child", async () => {
  const dir = tmp();
  try {
    const { io } = guardedIo(fakeSpawnFactory(slow));
    const p = plan(dir, [task("a", { timeoutMs: 60000 }), task("b", { timeoutMs: 60000 })]);
    const run = runPlan(p, { ...CFG, heartbeatSecs: 0.05, concurrency: 2 }, io);
    setTimeout(() => writeFileSync(stopPath(p.resultsDir), ""), 150);
    await run;
    const stopReap = io.reaps[0];
    deepEqual(stopReap.records.map((r) => r.id).sort(), ["a", "b"]);
    ok(stopReap.records.every((r) => Number.isInteger(r.pid) && r.settledMs === undefined), "open records only");
    deepEqual([...stopReap.opts.children.keys()].sort(), ["a", "b"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a stop never calls child.kill() outside the reap", async () => {
  const dir = tmp();
  try {
    const { io, state } = guardedIo(fakeSpawnFactory(slow));
    const p = plan(dir, [task("a", { timeoutMs: 60000 })]);
    const run = runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    setTimeout(() => writeFileSync(stopPath(p.resultsDir), ""), 150);
    await run;
    equal(state.bare, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SIGHUP stops the run through requestStop and the handler is removed on exit", async () => {
  const dir = tmp();
  try {
    const before = process.listenerCount("SIGHUP");
    const { io } = guardedIo(fakeSpawnFactory(slow));
    const p = plan(dir, [task("a", { timeoutMs: 60000 })]);
    const run = runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    setTimeout(() => process.emit("SIGHUP"), 150);
    const r = await run;
    equal(r.summary.stopped, true);
    equal(r.summary.stopReason, "signal:SIGHUP");
    equal(io.reaps.length > 0, true);
    equal(process.listenerCount("SIGHUP"), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reap that fell back is logged once, and the stop's message names the leaves", async () => {
  const dir = tmp();
  try {
    const { io } = guardedIo(fakeSpawnFactory(slow));
    const stub = io.reap;
    let first = true;
    io.reap = (records, opts) => {
      const r = stub(records, opts);
      if (!first) return r;
      first = false;
      return { killed: [], failure: { reason: "powershell: ETIMEDOUT", ids: records.map((x) => x.id) } };
    };
    const p = plan(dir, [task("a", { timeoutMs: 60000 })]);
    const run = runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    setTimeout(() => writeFileSync(stopPath(p.resultsDir), ""), 150);
    await run;
    const failed = logOf(p).filter((e) => e.event === "reap-failed");
    equal(failed.length, 1);
    deepEqual(failed[0].ids, ["a"]);
    ok(io.lines.some((l) => /descendants may remain/.test(l) && /\ba\b/.test(l)), io.lines.join("\n"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the low-memory valve reaps the newest leaf instead of bare-killing it", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory((call, i) => (i === 0 ? { delayMs: 400, output: "x" } : i === 1 ? { delayMs: 10_000, output: "x" } : { delayMs: 5, output: "x" }));
    const { io, state } = guardedIo(spawn, { freeMemMb: () => 10 });
    const p = plan(dir, [task("a", { timeoutMs: 60000 }), task("b", { timeoutMs: 60000 })]);
    const run = runPlan(p, { ...CFG, heartbeatSecs: 0.05, concurrency: 2, minFreeMemMb: 0, valveFreeMemMb: 100 }, io);
    await run;
    const valve = io.reaps.find((x) => x.records.some((r) => r.id === "b"));
    ok(valve, "the newest leaf was reaped");
    equal(valve.opts.killFirst, true, "the live child dies before the sweep starts");
    equal(state.bare, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the run end reaps every recorded leaf, earlier epochs included, before the summary is written", async () => {
  const dir = tmp();
  try {
    const { io } = guardedIo(fakeSpawnFactory(fast));
    const p = plan(dir, [task("a")]);
    // an earlier engine's leaf that never settled, on disk before this engine's run-start
    mkdirSync(p.resultsDir, { recursive: true });
    appendFileSync(join(p.resultsDir, "run.log"), `${JSON.stringify({ event: "leaf-spawn", id: "old", pid: 777_777, startedMs: 1 })}
`);
    let reapsAtSummary = null;
    const _writeSummary = (resultsDir, summary) => { reapsAtSummary = io.reaps.length; return writeSummary(resultsDir, summary); };
    const r = await runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io, { _writeSummary });
    equal(r.summary.tasks[0].state, "ok");
    const last = io.reaps.at(-1);
    deepEqual(last.records.map((x) => x.id).sort(), ["a", "old"]);
    ok(last.records.find((x) => x.id === "a").settledMs != null, "the settled leaf's window is closed");
    equal(reapsAtSummary, io.reaps.length, "every reap happened before writeSummary");
    equal(last.opts.engineAlive, true);
    ok(last.opts.lastBeatMs > 0 && last.opts.heartbeatMs === 50, JSON.stringify(last.opts));
    const old = last.records.find((x) => x.id === "old");
    ok(Number.isFinite(old.endMs) && old.endMs <= Date.now(), "an earlier epoch's unsettled leaf has a bounded window, never now");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the run end records a reaping leaf-settle for every leaf it swept, so a later epoch skips them", async () => {
  const dir = tmp();
  try {
    const { io } = guardedIo(fakeSpawnFactory(fast));
    const p = plan(dir, [task("a")]);
    mkdirSync(p.resultsDir, { recursive: true });
    appendFileSync(join(p.resultsDir, "run.log"), `${JSON.stringify({ event: "leaf-spawn", id: "old", pid: 777_777, startedMs: 1 })}
`);
    await runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    const reaped = logOf(p).filter((e) => e.event === "leaf-settle" && e.reaped);
    deepEqual(reaped.map((e) => e.id).sort(), ["a", "old"]);
    ok(reaped.every((e) => Number.isFinite(e.settledMs)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run end whose sweep fell back marks nothing reaped, so a later reap retries", async () => {
  const dir = tmp();
  try {
    const { io } = guardedIo(fakeSpawnFactory(fast));
    io.reap = (records) => ({ killed: [], failure: { reason: "powershell: ETIMEDOUT", ids: records.map((r) => r.id) } });
    const p = plan(dir, [task("a")]);
    await runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    equal(logOf(p).filter((e) => e.reaped).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
