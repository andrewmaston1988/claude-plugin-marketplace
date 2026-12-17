import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_COPY_ROOT, pluginIdentity, syncPluginCopy } from "../src/wsl/plugin-copy.mjs";
import { fixture, stubStartFetch } from "./helpers/wsl-exec-fixture.mjs";

const EXEC = new URL("../src/wsl/exec.mjs", import.meta.url);
const workerArgs = (entry) => [
  "--input-type=module", "-e",
  `const { workerMain } = await import(${JSON.stringify(entry.href)}); await workerMain({ toLocal: (path) => path });`,
];

function setup() {
  const f = fixture();
  const req = { cmd: "validate", argv: ["example.json"], cwd: f.logical, pluginRoot: f.pluginRoot, version: "requested" };
  const env = { ...process.env };
  delete env.SWARM_WORKER_HANDOFF;
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), 'console.log("in-process engine");');
  const workerDir = join(f.pluginRoot, "src", "wsl");
  mkdirSync(workerDir, { recursive: true });
  return { f, req, env, workerDir };
}

function runWorker({ raw, env, entry = EXEC }) {
  const result = spawnSync(process.execPath, workerArgs(entry), { input: raw, env, encoding: "utf8", timeout: 10000 });
  if (result.error || result.status !== 0) throw new Error(result.stderr, { cause: result.error });
  return result.stdout;
}

test("row 1 relays the synced worker's stdout and exit byte for byte", () => {
  const { req, env, workerDir } = setup();
  const raw = JSON.stringify(req, null, 2);
  const reply = '{ "line": "child 🐝", "s": "out" }\r\n{ "git": { "name": "branch" } }\n{ "exit": 7 }\n';
  writeFileSync(join(workerDir, "exec.mjs"), `
    import { readFileSync } from "node:fs";
    import { equal } from "node:assert/strict";
    export function workerMain() {
      equal(readFileSync(0, "utf8"), ${JSON.stringify(raw)});
      equal(process.env.SWARM_WORKER_HANDOFF, "1");
      const reply = ${JSON.stringify(reply)};
      const bytes = Buffer.from(reply);
      const split = bytes.indexOf(0xf0) + 2;
      process.stdout.write(bytes.subarray(0, split));
      setImmediate(() => process.stdout.write(bytes.subarray(split)));
      process.exitCode = 9;
    }
  `);

  equal(runWorker({ raw, env }), reply);
});

test("row 2 the worker serves in-process when the synced copy is its own root", () => {
  const { f, req, env } = setup();
  // Copy the real worker's modules into the fixture, keeping its stub engine.
  cpSync(new URL("../", import.meta.url), f.pluginRoot, { recursive: true });
  writeFileSync(join(f.pluginRoot, "package.json"), '{"type":"module","version":"fixture"}');
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), 'console.log(process.env.SWARM_WORKER_HANDOFF ?? "same root");');
  const synced = syncPluginCopy(f.pluginRoot, req.version, PLUGIN_COPY_ROOT, { _startFetch: stubStartFetch });
  const entry = pathToFileURL(join(synced, "src", "wsl", "exec.mjs"));
  equal(runWorker({ raw: JSON.stringify(req), env, entry }),
    '{"s":"out","line":"same root"}\n{"exit":0}\n');
});

test("row 3 the hand-off guard keeps a worker in-process even when the roots differ", () => {
  const { req, env, workerDir } = setup();
  writeFileSync(join(workerDir, "exec.mjs"), 'throw new Error("unexpected second hand-off");');

  equal(runWorker({ raw: JSON.stringify(req), env: { ...env, SWARM_WORKER_HANDOFF: "1" } }),
    '{"s":"out","line":"in-process engine"}\n{"exit":0}\n');
});

test("row 4 SIGTERM to the worker reaches the handed-off child", {
  skip: process.platform === "win32" && "Windows terminates the worker directly",
  timeout: 10000,
}, async (t) => {
  const { req, env, workerDir } = setup();
  writeFileSync(join(workerDir, "exec.mjs"), `
    export function workerMain() {
      const timer = setTimeout(() => { process.exitCode = 2; }, 3000);
      process.once("SIGTERM", () => {
        clearTimeout(timer);
        console.log('{ "s": "out", "line": "received SIGTERM" }');
        console.log('{ "exit": 0 }');
      });
      console.log('{ "s": "out", "line": "ready for SIGTERM" }');
    }
  `);
  const worker = spawn(process.execPath, workerArgs(EXEC), { env });
  t.after(() => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
  });
  const closed = once(worker, "close");
  let stdout = "";
  let sent = false;
  worker.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (!sent && stdout.includes('"ready for SIGTERM" }\n')) {
      sent = true;
      worker.kill("SIGTERM");
    }
  });
  worker.stdin.end(JSON.stringify(req));
  await closed;

  equal(stdout, '{ "s": "out", "line": "ready for SIGTERM" }\n{ "s": "out", "line": "received SIGTERM" }\n{ "exit": 0 }\n');
});

test("row 16 a child without an exit line reports the copy, process exit and stderr", () => {
  const { f, req, env, workerDir } = setup();
  writeFileSync(join(workerDir, "exec.mjs"), `
    export function workerMain() {
      console.error("fixture crash");
      process.exitCode = 23;
    }
  `);
  const copy = join(homedir(), ".swarm", "plugin", pluginIdentity(f.pluginRoot));
  const line = `swarm: the handed-off exec worker in ${copy} exited with code 23: fixture crash`;

  equal(runWorker({ raw: JSON.stringify(req), env }),
    JSON.stringify({ s: "err", line }) + '\n{"exit":1}\n');
});
