import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runTask } from "../src/scheduler.mjs";
import { readLeafRecords } from "../src/leaf-records.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { readRun } from "../src/runlog.mjs";
import { CFG, task } from "./helpers/scheduler-fixtures.mjs";

const terminal = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" })}\n`;

function harness({ emit = () => {}, timeoutMs = 1000, now = () => 5000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-leaf-rec-"));
  const child = new EventEmitter();
  child.pid = 4321;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const spawned = [];
  const reaps = [];
  const io = {
    spawn: (cmd, args, opts) => { spawned.push(opts); setTimeout(() => emit(child), 0); return child; },
    reap: (records, opts) => { reaps.push({ records, opts }); return { killed: [], failure: null }; },
    killTree: () => { throw new Error("the timeout kill must go through the reap"); },
    fetch: async () => ({ ok: true }), now, freeMemMb: () => Infinity,
    stdout: () => {}, snapshot: () => {}, maxLines: 0, env: process.env, exitDrainMs: 20,
  };
  const run = () => runTask(task("leaf-a", { timeoutMs }), "go", CFG, io, null, {}, { resultsDir: dir });
  const log = () => readFileSync(join(dir, "run.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  return { dir, child, io, spawned, reaps, run, log };
}

async function held(promise) {
  const keep = setInterval(() => {}, 1000);
  try { return await promise; } finally { clearInterval(keep); }
}

test("a leaf appends one leaf-spawn at spawn and one leaf-settle at exit", { timeout: 2000 }, async () => {
  let t = 5000;
  const h = harness({ now: () => t++, emit: (c) => { c.stdout.emit("data", terminal); c.emit("exit", 0); c.emit("close", 0); } });
  try {
    await held(h.run());
    const events = h.log().filter((e) => e.event?.startsWith("leaf-"));
    equal(events.length, 2);
    const [spawn, settle] = events;
    equal(spawn.event, "leaf-spawn");
    equal(spawn.id, "leaf-a");
    equal(spawn.pid, 4321);
    equal(spawn.startedMs, 5000, "taken from io.now() just before the spawn");
    equal(settle.event, "leaf-settle");
    equal(settle.id, "leaf-a");
    ok(settle.settledMs > spawn.startedMs);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("a leaf spawns detached on POSIX only", { timeout: 2000 }, async () => {
  const h = harness({ emit: (c) => { c.stdout.emit("data", terminal); c.emit("exit", 0); c.emit("close", 0); } });
  try {
    await held(h.run());
    equal(h.spawned[0].detached, process.platform !== "win32");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("the timeout kill reaps the leaf's record and never calls killTree", { timeout: 2000 }, async () => {
  const h = harness({ timeoutMs: 20 });
  try {
    const result = await held(h.run());
    equal(result.timedOut, true);
    equal(h.reaps.length, 1);
    deepEqual(h.reaps[0].records.map((r) => [r.id, r.pid]), [["leaf-a", 4321]]);
    equal(h.reaps[0].opts.children.get("leaf-a"), h.child);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("a failed reap at timeout writes one reap-failed event naming the leaf", { timeout: 2000 }, async () => {
  const h = harness({ timeoutMs: 20 });
  h.io.reap = () => ({ killed: [], failure: { reason: "powershell: ETIMEDOUT", ids: ["leaf-a"] } });
  try {
    await held(h.run());
    const failed = h.log().filter((e) => e.event === "reap-failed");
    equal(failed.length, 1);
    deepEqual(failed[0].ids, ["leaf-a"]);
    equal(failed[0].reason, "powershell: ETIMEDOUT");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("readLeafRecords keeps every epoch of a resumed run and pairs each settle with its spawn", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-leaf-rec-"));
  try {
    const lines = [
      { event: "run-start", ts: "2026-11-29T10:00:00.000Z", pid: 1, tasks: [{ id: "a" }, { id: "b" }] },
      { event: "leaf-spawn", id: "a", pid: 11, startedMs: 1000 },
      { event: "leaf-spawn", id: "b", pid: 12, startedMs: 1100 },
      { event: "leaf-settle", id: "a", settledMs: 2000 },
      { event: "run-start", ts: "2026-11-29T11:00:00.000Z", pid: 2, tasks: [{ id: "a" }, { id: "b" }] },
      { event: "leaf-spawn", id: "a", pid: 21, startedMs: 5000 },
      { event: "reap-failed", ids: ["a"], reason: "x" },
    ].map((l) => JSON.stringify(l));
    writeFileSync(join(dir, "run.log"), `${lines.join("\n")}\n{"event":"leaf-spa`);
    const { records, reapFailed } = readLeafRecords(dir);
    deepEqual(records, [
      { id: "a", pid: 11, startedMs: 1000, settledMs: 2000 },
      { id: "b", pid: 12, startedMs: 1100, endMs: Date.parse("2026-11-29T11:00:00.000Z") },
      { id: "a", pid: 21, startedMs: 5000 },
    ]);
    deepEqual(reapFailed, ["a"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("readLeafRecords on a missing log is empty", () => {
  deepEqual(readLeafRecords(join(tmpdir(), "swarm-no-such-run-dir")), { records: [], reapFailed: [] });
});

// ── lineage events and epoch windows ─────────────────────────────────────────────
const logFile = (events) => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-leaf-rec-"));
  writeFileSync(join(dir, "run.log"), events.map((e) => `${JSON.stringify(e)}
`).join(""));
  return dir;
};
const T = (min) => new Date(Date.UTC(2026, 10, 29, 10, min, 0)).toISOString();
const ms = (min) => Date.parse(T(min));

test("leaf-tree events accumulate on the leaf's record, in order, ignoring torn entries", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [] },
    { event: "leaf-spawn", ts: T(1), id: "a", pid: 11, startedMs: ms(1) },
    { event: "leaf-tree", ts: T(2), id: "a", atMs: ms(2), procs: [{ pid: 30, createdMs: 5 }, { pid: "x" }] },
    { event: "leaf-tree", ts: T(3), id: "a", atMs: ms(3), procs: [{ pid: 31, createdMs: 6 }] },
    { event: "leaf-tree", ts: T(3), id: "ghost", atMs: ms(3), procs: [{ pid: 99, createdMs: 1 }] },
  ]);
  try {
    const { records } = readLeafRecords(dir);
    deepEqual(records[0].tree, [{ pid: 30, createdMs: 5 }, { pid: 31, createdMs: 6 }]);
    equal(records.length, 1, "a tree event with no spawn makes no record");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unsettled leaf from an earlier epoch ends two beats after that epoch's last logged line", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [] },
    { event: "leaf-spawn", ts: T(1), id: "a", pid: 11, startedMs: ms(1) },
    { id: "a", ts: T(5), event: "activity", activity: "x" },
    { event: "run-start", ts: T(60), tasks: [] },
    { event: "leaf-spawn", ts: T(61), id: "b", pid: 12, startedMs: ms(61) },
  ]);
  try {
    const { records } = readLeafRecords(dir, { heartbeatMs: 30_000 });
    equal(records[0].endMs, ms(5) + 60_000, "last line plus two beats, not the next run-start an hour on");
    equal(records[1].endMs, undefined, "the current epoch's leaf is bounded by the live engine, not here");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an earlier epoch's window never runs past the next epoch's start", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [] },
    { event: "leaf-spawn", ts: T(1), id: "a", pid: 11, startedMs: ms(1) },
    { event: "run-start", ts: new Date(ms(1) + 5000).toISOString(), tasks: [] },
  ]);
  try {
    equal(readLeafRecords(dir, { heartbeatMs: 30_000 }).records[0].endMs, ms(1) + 5000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a settled leaf keeps no endMs, and a reaping settle marks the record reaped", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [] },
    { event: "leaf-spawn", ts: T(1), id: "a", pid: 11, startedMs: ms(1) },
    { event: "leaf-settle", ts: T(2), id: "a", settledMs: ms(2) },
    { event: "leaf-spawn", ts: T(3), id: "b", pid: 12, startedMs: ms(3) },
    { event: "leaf-settle", ts: T(4), id: "b", settledMs: ms(4), reaped: true },
    { event: "leaf-settle", ts: T(5), id: "a", settledMs: ms(5), reaped: true },
  ]);
  try {
    const { records } = readLeafRecords(dir);
    equal(records[0].reaped, true);
    equal(records[0].settledMs, ms(2), "a reap does not move a settle the leaf already made");
    equal(records[1].reaped, true);
    equal(records[1].settledMs, ms(4));
    equal(records[0].endMs, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a leaf-tree sample is not leaf activity: it never resets the quiet clock", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [{ id: "a", model: "m" }] },
    { id: "a", ts: T(1), state: "running" },
    { event: "leaf-tree", ts: T(9), id: "a", atMs: ms(9), procs: [{ pid: 30, createdMs: 5 }] },
  ]);
  try {
    equal(readRun(dir, { now: ms(10) }).tasks[0].lastEventMs, ms(1));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reaping settle marks every record of a reused id spawned before it", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [] },
    { event: "leaf-spawn", ts: T(1), id: "a", pid: 11, startedMs: ms(1) },
    { event: "leaf-settle", ts: T(2), id: "a", settledMs: ms(2) },
    { event: "leaf-spawn", ts: T(3), id: "a", pid: 12, startedMs: ms(3) },
    { event: "leaf-settle", ts: T(4), id: "a", settledMs: ms(4), reaped: true },
  ]);
  try {
    const { records } = readLeafRecords(dir);
    deepEqual(records.map((r) => r.reaped), [true, true]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── the environment marker ───────────────────────────────────────────────────────
import { basename } from "node:path";

test("a leaf's default CORRELATION_ID is swarm:<run id>:<task id>, so two runs with one task id differ", { timeout: 2000 }, async () => {
  const emit = (c) => { c.stdout.emit("data", terminal); c.emit("exit", 0); c.emit("close", 0); };
  const a = harness({ emit });
  const b = harness({ emit });
  try {
    a.io.env = { ...process.env, CORRELATION_ID: "" };
    b.io.env = { ...process.env, CORRELATION_ID: "" };
    await held(a.run());
    await held(b.run());
    equal(a.spawned[0].env.CORRELATION_ID, `swarm:${basename(a.dir)}:leaf-a`);
    equal(b.spawned[0].env.CORRELATION_ID, `swarm:${basename(b.dir)}:leaf-a`);
    ok(a.spawned[0].env.CORRELATION_ID !== b.spawned[0].env.CORRELATION_ID);
  } finally { rmSync(a.dir, { recursive: true, force: true }); rmSync(b.dir, { recursive: true, force: true }); }
});

test("an inherited CORRELATION_ID wins and is the one recorded in leaf-spawn", { timeout: 2000 }, async () => {
  const h = harness({ emit: (c) => { c.stdout.emit("data", terminal); c.emit("exit", 0); c.emit("close", 0); } });
  try {
    h.io.env = { ...process.env, CORRELATION_ID: "pipeline-77" };
    await held(h.run());
    equal(h.spawned[0].env.CORRELATION_ID, "pipeline-77");
    equal(h.log().find((e) => e.event === "leaf-spawn").corr, "pipeline-77");
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("leaf-spawn records the CORRELATION_ID the leaf was given", { timeout: 2000 }, async () => {
  const h = harness({ emit: (c) => { c.stdout.emit("data", terminal); c.emit("exit", 0); c.emit("close", 0); } });
  try {
    h.io.env = { ...process.env, CORRELATION_ID: "" };
    await held(h.run());
    equal(h.log().find((e) => e.event === "leaf-spawn").corr, h.spawned[0].env.CORRELATION_ID);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});

test("readLeafRecords reads a leaf's corr back, and leaves it off a record that had none", () => {
  const dir = logFile([
    { event: "run-start", ts: T(0), tasks: [] },
    { event: "leaf-spawn", ts: T(1), id: "a", pid: 11, startedMs: ms(1), corr: "swarm:r:a" },
    { event: "leaf-spawn", ts: T(1), id: "b", pid: 12, startedMs: ms(1) },
  ]);
  try {
    const { records } = readLeafRecords(dir);
    equal(records[0].corr, "swarm:r:a");
    ok(!("corr" in records[1]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("leaf-spawn records the host the leaf ran on, and readLeafRecords reads it back", { timeout: 2000 }, async () => {
  const h = harness({ emit: (c) => { c.stdout.emit("data", terminal); c.emit("exit", 0); c.emit("close", 0); } });
  try {
    await held(h.run());
    equal(h.log().find((e) => e.event === "leaf-spawn").host, hostId());
    equal(readLeafRecords(h.dir).records[0].host, hostId());
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
});
