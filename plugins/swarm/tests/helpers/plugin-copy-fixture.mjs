// Shared fixtures for the WSL plugin-copy suites: a minimal plugin source tree, the
// deterministic fetch stub, the pending/complete helpers the copy and prune cases both
// drive, and the live-process and lock records the retention rules are checked against.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pidAlive } from "../../src/pid-alive.mjs";
import {
  AGY_PENDING, MARKER as COMPLETE, PENDING_MARKER as PENDING, ensurePluginCopy,
} from "../../src/wsl/plugin-copy.mjs";

export { AGY_PENDING, COMPLETE, PENDING };
export const LAUNCHER = join("bin", "swarm");

export function fixtures() {
  const dir = mkdtempSync(join(tmpdir(), "swarm-plugin-copy-"));
  const src = join(dir, "src");
  mkdirSync(join(src, "scripts"), { recursive: true });
  mkdirSync(join(src, "bin"), { recursive: true });
  writeFileSync(join(src, "package.json"), '{"version": "1.2.3"}\n');
  writeFileSync(join(src, "scripts", "swarm.mjs"), "export {};\n");
  writeFileSync(join(src, "bin", "swarm.mjs"), "export {};\n");
  writeFileSync(join(src, "bin", "swarm-hook.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(src, "bin", "swarm-hook.cmd"), "@echo off\r\n");
  writeFileSync(join(src, "bin", "fetch-binary.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(src, "bin", "fetch-binary.cmd"), "@echo off\r\n");
  writeFileSync(join(src, "bin", "release.json"), '{"tag":"1.2.3"}\n');
  return { dir, src, root: join(dir, "plugin") };
}

// A source whose engine and shim never exit, so the pruner can see a live process running it.
export function stayingAliveFixture() {
  const f = fixtures();
  writeFileSync(join(f.src, "scripts", "swarm.mjs"), "setInterval(() => {}, 1000);\n");
  writeFileSync(join(f.src, "bin", "swarm.mjs"), "setInterval(() => {}, 1000);\n");
  return f;
}

export function writeLauncher(file, body = "#!/bin/sh\nexit 0\n") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body, { mode: 0o755 });
  chmodSync(file, 0o755);
}

// The deterministic stub: publishes an executable launcher into the destination copy and, when
// the copy carries the Antigravity request, records the completion the fetcher would run.
export function fetchStub({ publish = true, calls, completions, seenPending } = {}) {
  return (args) => {
    calls?.push(args);
    if (seenPending) seenPending.push(readPendingOrNull(args.copy));
    if (!publish) return;
    writeLauncher(args.publishPrimary);
    if (completions && existsSync(join(args.copy, AGY_PENDING))) {
      completions.push(JSON.parse(readFileSync(join(args.copy, AGY_PENDING), "utf8")));
    }
  };
}

export function ensureCompleting(src, version, root, extra = {}) {
  const calls = [];
  const copy = ensurePluginCopy(src, version, root, { ...extra, _startFetch: fetchStub({ publish: true, calls }) });
  return { copy, calls };
}

export function ensureDeclining(src, version, root, extra = {}) {
  const calls = [];
  const copy = ensurePluginCopy(src, version, root, { ...extra, _startFetch: fetchStub({ publish: false, calls }) });
  return { copy, calls };
}

export const pendingPath = (copy) => join(copy, PENDING);
export function readPendingOrNull(copy) {
  try { return JSON.parse(readFileSync(pendingPath(copy), "utf8")); } catch { return null; }
}
export function rewritePending(copy, patch) {
  const record = readPendingOrNull(copy);
  writeFileSync(pendingPath(copy), JSON.stringify({ ...record, ...patch }));
  return { ...record, ...patch };
}

export const waitFor = async (predicate, { timeout = 8000, interval = 25 } = {}) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
};

export const spawnAlive = (script) => {
  const child = spawn(process.execPath, [script], { stdio: "ignore", detached: true });
  child.unref();
  return child;
};

// The same liveness rule the pruner applies to a lock owner, so an assertion cannot
// disagree with the code under test about whether a pid is gone.
export { pidAlive };
export const pidIsGone = (pid) => !pidAlive(pid);

// A live process's command line, as the pruner reads it: `/proc` on POSIX. Windows has no
// `/proc`, so there the pid answering is the signal; the pruner reads the command line
// through its own process listing, which is the mechanism under test.
const cmdlineOf = (pid) => {
  try { return readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { return ""; }
};

export const processUp = (pid) => (process.platform === "win32" ? pidAlive(pid) : cmdlineOf(pid).length > 0);
export const processRunning = (pid, script) => (process.platform === "win32" ? pidAlive(pid) : cmdlineOf(pid).includes(script));

// The start time the fetcher records for a live process. Windows has no `ps`; the pruner
// checks the instance by pid and falls back to the recorded attempt age, so an empty start
// time is the honest record there.
export function processStart(pid) {
  if (process.platform === "win32") return "";
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  return (r.stdout ?? "").trim().replace(/\s+/g, " ");
}

// Publish a fetch lock over `fetchDir` owned by `pid`, in the shape the fetcher writes it.
export function writeLockRecord(fetchDir, pid) {
  mkdirSync(join(fetchDir, "lock"), { recursive: true });
  writeFileSync(join(fetchDir, "lock", "pid"), JSON.stringify({ pid, startTime: processStart(pid), attempt: Math.floor(Date.now() / 1000) }));
}

// A real upgrade interval is longer than the fetcher's lock-initialization window; a fixture
// must not rely on that window protecting an older pending copy.
export function backdatePending(copy) {
  const file = pendingPath(copy);
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, attempt: Math.floor(Date.now() / 1000) - 31 }));
}
