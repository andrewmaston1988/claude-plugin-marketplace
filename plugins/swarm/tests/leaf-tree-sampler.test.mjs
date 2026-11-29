import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createTreeSampler } from "../src/scheduler/leaf-tree-sampler.mjs";
import { runPlan } from "../src/scheduler.mjs";
import { stopPath } from "../src/results.mjs";
import { CFG, tmp, task, plan, fakeSpawnFactory, makeIo } from "./helpers/scheduler-fixtures.mjs";

const events = (dir) => (existsSync(join(dir, "run.log")) ? readFileSync(join(dir, "run.log"), "utf8") : "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === "leaf-tree");
const table = (...rows) => ({ procs: new Map(rows.map(([pid, ppid, created]) => [pid, { pid, ppid, created }])) });
const liveChild = (pid) => ({ pid, exitCode: null, signalCode: null });
const flush = () => new Promise((r) => setTimeout(r, 10));

function rig(listings, { children } = {}) {
  const dir = tmp();
  const calls = { n: 0 };
  const queue = [...listings];
  const ctx = {
    plan: { resultsDir: dir },
    children: new Map(children ?? [["a", liveChild(100)], ["b", liveChild(200)]]),
    io: { now: () => 7777, listProcesses: () => { calls.n++; const next = queue.length > 1 ? queue.shift() : queue[0]; return typeof next === "function" ? next() : Promise.resolve(next); } },
  };
  return { dir, ctx, calls, sample: createTreeSampler(ctx) };
}

test("one listing serves every live leaf, and each leaf records only its own descendants", async () => {
  const r = rig([table([100, 1, 50], [110, 100, 60], [111, 110, 70], [200, 1, 55], [210, 200, 65], [999, 1, 10])]);
  try {
    r.sample();
    await flush();
    equal(r.calls.n, 1);
    const ev = events(r.dir);
    deepEqual(ev.map((e) => e.id), ["a", "b"]);
    deepEqual(ev[0].procs, [{ pid: 110, createdMs: 60 }, { pid: 111, createdMs: 70 }]);
    deepEqual(ev[1].procs, [{ pid: 210, createdMs: 65 }]);
    equal(ev[0].atMs, 7777);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("a later sample appends only descendants not already recorded, and nothing when none are new", async () => {
  const first = table([100, 1, 50], [110, 100, 60]);
  const second = table([100, 1, 50], [110, 100, 60], [120, 110, 80]);
  const r = rig([first, first, second], { children: [["a", liveChild(100)]] });
  try {
    for (let i = 0; i < 3; i++) { r.sample(); await flush(); }
    const ev = events(r.dir);
    equal(ev.length, 2, "the repeat sample adds no event");
    deepEqual(ev[1].procs, [{ pid: 120, createdMs: 80 }]);
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("sampling never awaits the listing, and a listing in flight is not started twice", async () => {
  let release;
  const r = rig([() => new Promise((res) => { release = res; })], { children: [["a", liveChild(100)]] });
  try {
    equal(r.sample(), undefined, "returns at once");
    r.sample();
    r.sample();
    equal(r.calls.n, 1);
    release(table([100, 1, 50], [110, 100, 60]));
    await flush();
    r.sample();
    await flush();
    equal(r.calls.n, 2, "a finished listing frees the next beat to sample");
  } finally { rmSync(r.dir, { recursive: true, force: true }); }
});

test("no sampler io, no live leaf, or a failed listing records nothing and throws nothing", async () => {
  const none = rig([table()], { children: [] });
  const exited = rig([table()], { children: [["a", { pid: 100, exitCode: 0, signalCode: null }]] });
  const failing = rig([{ error: "powershell: ETIMEDOUT" }, () => { throw new Error("spawn"); }], { children: [["a", liveChild(100)]] });
  const bare = rig([table()]);
  delete bare.ctx.io.listProcesses;
  try {
    for (const r of [none, exited, bare]) { r.sample(); await flush(); }
    equal(none.calls.n + exited.calls.n, 0, "nothing live means no listing");
    failing.sample(); await flush();
    failing.sample(); await flush();
    for (const r of [none, exited, failing, bare]) equal(events(r.dir).length, 0);
  } finally { for (const r of [none, exited, failing, bare]) rmSync(r.dir, { recursive: true, force: true }); }
});

test("a heartbeat with a listing that never returns does not stall the engine or its stop", async () => {
  const dir = tmp();
  try {
    let asked = 0;
    const io = makeIo(fakeSpawnFactory(() => ({ delayMs: 10_000, output: "x" })), { listProcesses: () => { asked++; return new Promise(() => {}); } });
    const p = plan(dir, [task("a", { timeoutMs: 60000 })]);
    const run = runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    setTimeout(() => writeFileSync(stopPath(p.resultsDir), ""), 300);
    const r = await run;
    equal(r.summary.stopped, true);
    ok(asked >= 1, "the heartbeat did sample");
    equal(asked, 1, "and a listing still in flight is never doubled");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a live leaf's descendants reach run.log from the heartbeat", async () => {
  const dir = tmp();
  try {
    const io = makeIo(fakeSpawnFactory(() => ({ delayMs: 600, output: "x" })), {
      listProcesses: async () => table([900_000, 1, 50], [900_001, 900_000, 60]),
    });
    const p = plan(dir, [task("a", { timeoutMs: 60000 })]);
    await runPlan(p, { ...CFG, heartbeatSecs: 0.05 }, io);
    const ev = events(p.resultsDir);
    equal(ev.length, 1);
    deepEqual(ev[0].procs, [{ pid: 900_001, createdMs: 60 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
