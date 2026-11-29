import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runTask } from "../src/scheduler.mjs";
import { readLeafRecords } from "../src/leaf-records.mjs";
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
      { id: "b", pid: 12, startedMs: 1100 },
      { id: "a", pid: 21, startedMs: 5000 },
    ]);
    deepEqual(reapFailed, ["a"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("readLeafRecords on a missing log is empty", () => {
  deepEqual(readLeafRecords(join(tmpdir(), "swarm-no-such-run-dir")), { records: [], reapFailed: [] });
});
