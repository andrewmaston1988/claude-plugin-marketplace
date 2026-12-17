import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { stopRunOnSigterm } from "../src/wsl/exec.mjs";
import { stopPath } from "../src/results.mjs";
import { askFixture, call, fixture, pushFixture, text } from "./helpers/wsl-exec-fixture.mjs";
import { hostId } from "../src/wsl/paths.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";

// exec.mjs re-exports the SIGTERM helper rather than owning it; importing a binding it never
// references is how the moved deadline constant left a dead import behind.
test("exec.mjs imports only the stop-sigterm bindings it references", () => {
  const source = readFileSync(new URL("../src/wsl/exec.mjs", import.meta.url), "utf8");
  const match = /import \{([^}]+)\} from "\.\/stop-sigterm\.mjs";/.exec(source);
  ok(match, "the stop-sigterm import is present");
  for (const name of match[1].split(",").map((part) => part.trim()).filter(Boolean)) {
    const references = source.match(new RegExp(`\\b${name}\\b`, "g")) ?? [];
    ok(references.length > 1, `${name} is imported but never referenced`);
  }
});

test("SIGTERM after the engine names its results directory writes that run's stop file", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-stop-"));
  const other = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-stop-"));
  const proc = new EventEmitter();
  const onLine = stopRunOnSigterm(proc);

  onLine("watch:      node swarm.mjs status --watch");
  onLine(`resultsDir: ${dir}`);
  onLine(`resultsDir: ${other}`);
  ok(!existsSync(stopPath(dir)), "stopped before any SIGTERM");
  proc.emit("SIGTERM");

  ok(existsSync(stopPath(dir)));
  equal(readFileSync(stopPath(dir), "utf8"), "");
  ok(!existsSync(stopPath(other)), "a later resultsDir line redirected the stop");
});

test("SIGTERM before the engine names its results directory writes the stop file once the line arrives", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-stop-"));
  const proc = new EventEmitter();
  const onLine = stopRunOnSigterm(proc);

  proc.emit("SIGTERM");
  onLine("some other output");
  ok(!existsSync(stopPath(dir)));
  onLine(`resultsDir: ${dir}`);

  ok(existsSync(stopPath(dir)));
});

test("a stop file that cannot be written is reported, not thrown", () => {
  const proc = new EventEmitter();
  const errors = [];
  const onLine = stopRunOnSigterm(proc, (e) => errors.push(e.code));

  proc.emit("SIGTERM");
  onLine(`resultsDir: ${join(tmpdir(), "swarm-wsl-exec-stop-missing", randomUUID())}`);

  deepEqual(errors, ["ENOENT"]);
});

test("the stop file is written again on every interval after SIGTERM, so the engine's startup clear cannot swallow it", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-stop-"));
  const proc = new EventEmitter();
  const timers = [];
  const timer = (fn, ms) => {
    timers.push({ fn, ms });
    return { unref: () => {} };
  };
  const onLine = stopRunOnSigterm(proc, () => {}, timer);

  onLine(`resultsDir: ${dir}`);
  equal(timers.length, 0, "a timer ran before any SIGTERM");
  proc.emit("SIGTERM");
  ok(existsSync(stopPath(dir)));
  equal(timers.length, 1);
  equal(timers[0].ms, 2000);

  rmSync(stopPath(dir));
  timers[0].fn();

  ok(existsSync(stopPath(dir)), "the engine's clear removed the stop file for good");
});

test("once the engine has exited the stop file is never written again, so a run resumed into the same results dir is not stopped", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-stop-"));
  const proc = new EventEmitter();
  const timers = [];
  const timer = (fn) => {
    timers.push(fn);
    return { unref: () => {} };
  };
  const onLine = stopRunOnSigterm(proc, () => {}, timer);

  onLine(`resultsDir: ${dir}`);
  proc.emit("SIGTERM");
  rmSync(stopPath(dir));
  onLine.end();
  timers[0]();

  ok(!existsSync(stopPath(dir)), "a tick after the engine exited rewrote the stop file");
});

test("a SIGTERM that comes after the engine has exited writes no stop file", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-wsl-exec-stop-"));
  const proc = new EventEmitter();
  const timers = [];
  const onLine = stopRunOnSigterm(proc, () => {}, (fn) => timers.push(fn));

  onLine(`resultsDir: ${dir}`);
  onLine.end();
  proc.emit("SIGTERM");

  ok(!existsSync(stopPath(dir)));
  equal(timers.length, 0);
});

test("a stop file that keeps failing to write is reported once per failure kind", () => {
  const proc = new EventEmitter();
  const errors = [];
  const timers = [];
  const timer = (fn) => {
    timers.push(fn);
    return { unref: () => {} };
  };
  const onLine = stopRunOnSigterm(proc, (e) => errors.push(e.code), timer);

  proc.emit("SIGTERM");
  onLine(`resultsDir: ${join(tmpdir(), "swarm-wsl-exec-stop-missing", randomUUID())}`);
  timers[0]();
  timers[0]();

  deepEqual(errors, ["ENOENT"]);
});

test("a run stopped before the engine spawns drops its snapshots and never spawns the engine", async () => {
  const f = fixture();
  const root = join(homedir(), ".swarm-service", "snapshots");
  const listed = () => (existsSync(root) ? readdirSync(root).flatMap((base) => readdirSync(join(root, base)).map((name) => join(root, base, name))) : []);
  const during = [];
  let spawned = false;

  const { code, lines } = await call(f, {
    cmd: "run",
    argv: ["m.json"],
    stub: "",
    seams: {
      spawnEngine: async () => {
        spawned = true;
        return 0;
      },
      stopped: () => {
        during.push(...listed());
        return true;
      },
    },
  });

  equal(code, 1);
  equal(spawned, false);
  deepEqual(text(lines, "err"), ["swarm: the client left before the run started"]);
  ok(during.length > 0, "no snapshot existed when the run was stopped");
  for (const snapshot of during) ok(!existsSync(snapshot), `${snapshot} was left behind`);
});

const STOPPED_WORKER = fileURLToPath(new URL("./helpers/stopped-exec-worker.mjs", import.meta.url));
const SIGNALLED_ASK_WORKER = fileURLToPath(new URL("./helpers/signalled-ask-worker.mjs", import.meta.url));

test("a worker whose client leaves while the run is prepared drops the run and never spawns the engine", { skip: process.platform === "win32" && "a signal ends a Windows process outright" }, () => {
  const f = fixture();
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), "");
  const root = join(homedir(), ".swarm-service", "snapshots");
  const listed = () => (existsSync(root) ? readdirSync(root).flatMap((base) => readdirSync(join(root, base)).map((name) => join(root, base, name))) : []);
  const before = new Set(listed());
  pushFixture(f);
  const spawned = join(f.base, "spawned");
  const req = { cmd: "run", argv: ["m.json"], cwd: f.logical, version: randomUUID(), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: f.repos };

  const r = spawnSync(process.execPath, [STOPPED_WORKER], { input: JSON.stringify(req), env: { ...process.env, SWARM_TEST_SPAWNED: spawned }, encoding: "utf8" });

  deepEqual(r.stdout.trim().split("\n").map((l) => JSON.parse(l)), [{ s: "err", line: "swarm: the client left before the run started" }, { exit: 1 }]);
  ok(!existsSync(spawned), "the engine spawned after the client left");
  deepEqual(listed().filter((s) => !before.has(s)), []);
});

test("an ask worker whose client leaves mid-ask runs to the end, record write included", { skip: process.platform === "win32" && "a signal ends a Windows process outright" }, async () => {
  const { f } = await askFixture("");
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), "");
  const req = { cmd: "ask", argv: [f.requesterDir, "leaf", "why?"], cwd: f.logical, version: randomUUID(), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: [] };
  rmSync(join(f.resultsDir, "wsl.json"));
  writeWslRecord(f.resultsDir, { pathMap: [{ logical: f.logical, physical: f.clonePath, head: f.head, snapshot: null }], pushed: {}, failures: [] });

  const r = spawnSync(process.execPath, [SIGNALLED_ASK_WORKER], { input: JSON.stringify(req), encoding: "utf8" });

  deepEqual(r.stdout.trim().split("\n").map((l) => JSON.parse(l)).at(-1), { exit: 0 }, r.stdout + r.stderr);
  equal(readWslRecord(f.resultsDir).host, hostId(), "the ask's record write did not happen");
});
