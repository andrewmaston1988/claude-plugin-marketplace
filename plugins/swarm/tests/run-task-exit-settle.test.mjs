import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { runTask, makeDefaultIo } from "../src/scheduler.mjs";
import { CFG, task } from "./helpers/scheduler-fixtures.mjs";

const terminal = `${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" })}\n`;
function childIo(emit) {
  const child = new EventEmitter();
  child.pid = 1234;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  const io = {
    spawn: () => { setTimeout(() => emit(child), 0); return child; },
    fetch: async () => ({ ok: true }), now: () => Date.now(), freeMemMb: () => Infinity,
    stdout: () => {}, snapshot: () => {}, maxLines: 0, env: process.env,
  };
  return { io, child };
}
const run = (io, timeoutMs = 1000) => runTask(task("exit-settle", { timeoutMs }), "go", CFG, io, null, {});

// runTask unrefs its timers, and a real child's stdio pipes are what keep the
// loop alive until the drain fires. The fake child here is a bare EventEmitter
// holding no handles, so without this the loop can empty out mid-await and the
// test runner cancels the pending test.
async function held(promise) {
  const keep = setInterval(() => {}, 1000);
  try { return await promise; } finally { clearInterval(keep); }
}

test("exit without close drains the terminal stdout and settles", { timeout: 500 }, async () => {
  const { io } = childIo((child) => {
    child.stdout.emit("data", terminal);
    child.emit("exit", 0);
  });
  const result = await held(run({ ...io, exitDrainMs: 20 }));
  equal(result.ok, true);
});

test("timeout settles when neither exit nor close arrives", { timeout: 500 }, async () => {
  const { io } = childIo(() => {});
  const result = await held(run({ ...io, exitDrainMs: 15 }, 20));
  equal(result.timedOut, true);
  equal(result.ok, false);
});

test("exit drain preserves stdout that arrives before close", { timeout: 500 }, async () => {
  const { io } = childIo((child) => {
    child.emit("exit", 0);
    setTimeout(() => child.stdout.emit("data", terminal), 5);
    setTimeout(() => child.emit("close", 0), 10);
  });
  const result = await held(run({ ...io, exitDrainMs: 50 }));
  equal(result.ok, true);
  equal(result.raw, terminal, "stdout emitted after exit must be parsed before close settles");
});

test("close wins without destroying either stream", { timeout: 500 }, async () => {
  let destroyed = 0;
  const { io } = childIo((child) => {
    child.stdout.destroy = () => destroyed++;
    child.stderr.destroy = () => destroyed++;
    child.stdout.emit("data", terminal);
    child.emit("exit", 0);
    child.emit("close", 0);
  });
  const result = await held(run({ ...io, exitDrainMs: 20 }));
  equal(result.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 30));
  equal(destroyed, 0);
});

test("error after exit settles as a spawn error", { timeout: 500 }, async () => {
  const { io } = childIo((child) => {
    child.emit("exit", 0);
    const error = new Error("spawn failed");
    error.code = "ENOENT";
    child.emit("error", error);
  });
  const result = await held(run({ ...io, exitDrainMs: 30 }));
  equal(result.ok, false);
  equal(result.errorCode, "ENOENT");
});

test("timeout reaps the leaf and preserves an exit code during drain", { timeout: 500 }, async () => {
  let killed;
  // exit lands at 25 ms, INSIDE a drain the 10 ms timeout already armed.
  const { io } = childIo((child) => setTimeout(() => child.emit("exit", 9), 25));
  const result = await held(run({ ...io, exitDrainMs: 60, reap: (_records, { children }) => { killed = children.get("exit-settle"); return { killed: [], failure: null }; } }, 10));
  ok(killed);
  equal(result.timedOut, true);
  equal(result.exit, 9);
  equal(makeDefaultIo().exitDrainMs, 2000);
});

// The exit lands well inside the run and the deadline passes well after it: a
// 5 ms/15 ms pair rounds into the same coarse Windows timer tick and the
// deadline wins about half the time, which tests the clock rather than the guard.
test("an exit before the deadline settles as success, never as a timeout", { timeout: 2000 }, async () => {
  let killCalls = 0;
  const { io } = childIo((child) => {
    child.stdout.emit("data", terminal);
    setTimeout(() => child.emit("exit", 0), 5);
  });
  const result = await held(run({ ...io, exitDrainMs: 250, reap: () => { killCalls++; return { killed: [], failure: null }; } }, 100));
  equal(result.ok, true);
  ok(!result.timedOut);
  equal(result.exit, 0);
  equal(killCalls, 0);
});

test("Windows default tree kill uses taskkill recursively and forcibly", () => {
  let call;
  const io = makeDefaultIo({ platform: "win32", spawnSync: (...args) => { call = args; } });
  io.killTree({ pid: 73, kill() { throw new Error("must use taskkill"); } });
  deepEqual(call[0], "taskkill");
  deepEqual(call[1], ["/PID", "73", "/T", "/F"]);
  deepEqual(call[2], { stdio: "ignore", windowsHide: true, timeout: 5000 });
});

test("transient-startup retries the same invocation and succeeds without closing leafLog early", { timeout: 2000 }, async () => {
  let attempts = 0;
  const writes = [];
  let ended = 0;
  const leafLog = { write: (s) => writes.push(String(s)), end: (cb) => { ended++; cb?.(); }, get writableFinished() { return ended > 0; } };
  const transientRunner = {
    id: "claude",
    buildInvocation: (_task, prompt) => ({ argv: ["fake-cli", prompt], env: {} }),
    classifyExit: (code, parsed) => code === 0
      ? { terminal: true, output: parsed?.output }
      : { terminal: false, error: { code: "transient-startup", message: "EPERM rename cli-config.json" } },
  };
  const io = {
    spawn() {
      attempts++;
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 100 + attempts });
      queueMicrotask(() => {
        if (attempts < 3) {
          child.stderr.emit("data", "Error: EPERM: rename cli-config.json\n");
          child.emit("close", 1);
        } else {
          child.stdout.emit("data", terminal);
          child.emit("close", 0);
        }
      });
      return child;
    },
    killTree() {},
    now: () => Date.now(),
    env: {},
    transientStartupBackoffMs: 0,
  };
  const result = await held(runTask(
    task("transient-ok", { timeoutMs: 2000 }),
    "hi",
    CFG,
    io,
    leafLog,
    {},
    { runnerRegistry: { resolve: () => transientRunner, get: () => transientRunner } },
  ));
  equal(result.ok, true);
  equal(attempts, 3);
  equal(ended, 1);
  ok(writes.some((w) => w.includes("retrying (1/3)")));
  ok(writes.some((w) => w.includes("retrying (2/3)")));
});

test("transient-startup stops after exhausting max retries", { timeout: 2000 }, async () => {
  let attempts = 0;
  const transientRunner = {
    id: "claude",
    buildInvocation: (_task, prompt) => ({ argv: ["fake-cli", prompt], env: {} }),
    classifyExit: () => ({ terminal: false, error: { code: "transient-startup", message: "EPERM rename cli-config.json" } }),
  };
  const io = {
    spawn() {
      attempts++;
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 200 + attempts });
      queueMicrotask(() => child.emit("close", 1));
      return child;
    },
    killTree() {},
    now: () => Date.now(),
    env: {},
    transientStartupBackoffMs: 0,
    transientStartupRetries: 2,
  };
  const result = await held(runTask(
    task("transient-fail", { timeoutMs: 2000 }),
    "hi",
    CFG,
    io,
    null,
    {},
    { runnerRegistry: { resolve: () => transientRunner, get: () => transientRunner } },
  ));
  equal(result.ok, false);
  equal(result.errorCode, "transient-startup");
  equal(attempts, 3);
});
