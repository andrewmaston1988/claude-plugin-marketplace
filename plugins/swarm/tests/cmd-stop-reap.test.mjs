import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { cmdStop } from "../scripts/cmd-stop.mjs";
import { setSink } from "../src/ui.mjs";
import { gateConfig, tmp } from "./helpers/cli-fixture.mjs";
import { hostId } from "../src/wsl/paths.mjs";

const NOW = Date.now();
const line = (o) => JSON.stringify({ ts: new Date(NOW).toISOString(), ...o });

// A run dir whose engine is dead (log only, no heartbeat) with the given leaf events.
function deadRun(dir, events) {
  const resultsDir = join(dir, "out");
  mkdirSync(resultsDir, { recursive: true });
  const tasks = [{ id: "a", provider: "claude", model: "m" }, { id: "b", provider: "claude", model: "m" }];
  writeFileSync(join(resultsDir, "run.log"), [line({ event: "run-start", tasks }), line({ id: "a", state: "running" }), ...events.map(line)].join("\n") + "\n");
  return resultsDir;
}

async function stop(dir, reap) {
  const cfg = join(dir, "config.json");
  writeFileSync(cfg, gateConfig({ heartbeatSecs: 0.1 }));
  const prev = process.env.SWARM_CONFIG;
  process.env.SWARM_CONFIG = cfg;
  let stdout = "", stderr = "";
  const restore = setSink({ stdout: { write: (s) => { stdout += s; return true; } }, stderr: { write: (s) => { stderr += s; return true; } } });
  try { return { status: await cmdStop([join(dir, "out")], { reap }), stdout, stderr }; }
  finally { restore(); if (prev === undefined) delete process.env.SWARM_CONFIG; else process.env.SWARM_CONFIG = prev; }
}

test("stop on a dead engine reaps the recorded leaves with the dead-engine window, and names them", async () => {
  const dir = tmp();
  try {
    deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000 }, { event: "leaf-spawn", id: "b", pid: 4200, startedMs: NOW - 4000 }, { event: "leaf-settle", id: "b", settledMs: NOW - 3000 }]);
    const calls = [];
    const r = await stop(dir, (records, opts) => { calls.push({ records, opts }); return { killed: [{ id: "a", pid: 4101 }], failure: null }; });
    equal(r.status, 0, r.stdout + r.stderr);
    equal(calls.length, 1);
    deepEqual(calls[0].records.map((x) => x.id), ["a", "b"]);
    equal(calls[0].opts.engineAlive, false);
    equal(calls[0].opts.heartbeatMs, 100);
    ok(calls[0].opts.lastBeatMs > 0, "the last beat bounds an unsettled leaf's window");
    ok(r.stdout.includes("a"), r.stdout);
    ok(/reaped|killed/.test(r.stdout), r.stdout);
    ok(!r.stdout.includes("no process touched"), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stop on a dead engine refuses a run whose leaves ran on another host, reaping nothing and recording no stop", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000, host: "wsl:other-distro" }]);
    const r = await stop(dir, () => { throw new Error("a foreign pid must never be reaped"); });
    equal(r.status, 1, r.stdout + r.stderr);
    ok(r.stderr.includes("its leaves ran on wsl:other-distro") && r.stderr.includes("stop it from there"), r.stderr);
    const log = readFileSync(join(resultsDir, "run.log"), "utf8");
    ok(!log.includes('"run-stop"'), log);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stop on a dead engine reaps leaves recorded on this host", async () => {
  const dir = tmp();
  try {
    deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000, host: hostId() }]);
    let reaped = 0;
    const r = await stop(dir, () => { reaped++; return { killed: [], failure: null }; });
    equal(r.status, 0, r.stdout + r.stderr);
    equal(reaped, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stop on a dead engine treats a distro name that differs only in case as this host", async () => {
  const dir = tmp();
  const prev = process.env.WSL_DISTRO_NAME;
  process.env.WSL_DISTRO_NAME = "My-Distro";
  try {
    deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000, host: "wsl:my-distro" }]);
    let reaped = 0;
    const r = await stop(dir, () => { reaped++; return { killed: [], failure: null }; });
    equal(r.status, 0, r.stdout + r.stderr);
    equal(reaped, 1);
  } finally {
    if (prev === undefined) delete process.env.WSL_DISTRO_NAME; else process.env.WSL_DISTRO_NAME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop on a dead engine with no leaf records still says no process was touched", async () => {
  const dir = tmp();
  try {
    deadRun(dir, []);
    const r = await stop(dir, () => { throw new Error("nothing to reap"); });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.includes("no process touched"), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stop on a dead engine says when the reap fell back and descendants may remain", async () => {
  const dir = tmp();
  try {
    deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000 }]);
    const r = await stop(dir, () => ({ killed: [], failure: { reason: "no PowerShell found", ids: ["a"] } }));
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.includes("descendants may remain for: a"), r.stdout);
    ok(r.stdout.includes("no PowerShell found"), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a live stop prints the reap-failed fallback from the run log after 'stopped'", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir, [{ event: "reap-failed", reason: "timed out", ids: ["a"] }]);
    writeFileSync(join(resultsDir, "heartbeat"), `${new Date().toISOString()} 4321\n`);
    setTimeout(() => writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ finished: new Date().toISOString(), stopped: true, tasks: [] })), 80);
    const r = await stop(dir, () => { throw new Error("the live engine reaps, not the stop command"); });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.indexOf("stopped") >= 0 && r.stdout.includes("descendants may remain for: a"), r.stdout);
    ok(readFileSync(join(resultsDir, "run.log"), "utf8").includes("reap-failed"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a live stop waits past two beats while the engine is still reaping", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir, []);
    writeFileSync(join(resultsDir, "heartbeat"), `${new Date().toISOString()} 4321\n`);
    // Two beats are 200 ms here; a process listing legitimately takes longer than that.
    setTimeout(() => writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ finished: new Date().toISOString(), stopped: true, tasks: [] })), 600);
    const r = await stop(dir, () => { throw new Error("the live engine reaps, not the stop command"); });
    equal(r.status, 0, r.stdout + r.stderr);
    ok(r.stdout.includes("stopped"), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The dead-engine path writes the results dir, and every such write is guarded by the
// engine claim. Stop is a maintenance writer, so it takes that authority itself — the
// claim is on disk for the whole write window and gone when stop exits.
test("stop on a dead engine holds a maintenance claim across its writes and releases it", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000 }]);
    let seenDuringReap;
    const r = await stop(dir, () => {
      // reapAndLog appends the reap failure to run.log while the claim must be bound.
      seenDuringReap = existsSync(join(resultsDir, "engine.lock"));
      return { killed: [], failure: null };
    });
    equal(r.status, 0, r.stdout + r.stderr);
    equal(seenDuringReap, true, "the maintenance claim must be on disk while reapAndLog writes");
    equal(existsSync(join(resultsDir, "engine.lock")), false, "stop must release its maintenance claim");
    ok(readFileSync(join(resultsDir, "run.log"), "utf8").includes('"run-stop"'), "the guarded run-stop write must land");
    ok(existsSync(join(resultsDir, "summary.json")), "the guarded summary write must land");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The liveness read and the claim are not one step: a live engine can appear between them.
// The claim refuses, and stop writes nothing — no run-stop, no summary, no reaped pid.
test("stop on a dead engine refuses and writes nothing when a live claim appeared", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir, [{ event: "leaf-spawn", id: "a", pid: 4100, startedMs: NOW - 5000 }]);
    writeFileSync(join(resultsDir, "engine.lock"), `${new Date().toISOString()} ${process.pid} ${hostId()}\n`);
    const r = await stop(dir, () => { throw new Error("a live claim must stop the dead-engine reap"); });
    equal(r.status, 1, r.stdout + r.stderr);
    ok(/already has a live engine/.test(r.stderr), r.stderr);
    ok(!readFileSync(join(resultsDir, "run.log"), "utf8").includes('"run-stop"'), "no run-stop may be written");
    equal(existsSync(join(resultsDir, "summary.json")), false, "no summary may be written");
    equal(readFileSync(join(resultsDir, "engine.lock"), "utf8").trim().split(" ")[1], String(process.pid),
      "the live owner's claim must be left untouched");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The live path only drops the stop signal; it is not a results write and takes no claim.
test("a live stop writes only the stop signal and takes no engine claim", async () => {
  const dir = tmp();
  try {
    const resultsDir = deadRun(dir, []);
    writeFileSync(join(resultsDir, "heartbeat"), `${new Date().toISOString()} 4321\n`);
    setTimeout(() => writeFileSync(join(resultsDir, "summary.json"), JSON.stringify({ finished: new Date().toISOString(), stopped: true, tasks: [] })), 80);
    const r = await stop(dir, () => { throw new Error("the live engine reaps, not the stop command"); });
    equal(r.status, 0, r.stdout + r.stderr);
    equal(existsSync(join(resultsDir, "engine.lock")), false, "the live path must not take a maintenance claim");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
