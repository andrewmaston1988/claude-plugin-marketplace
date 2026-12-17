import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok, throws } from "node:assert/strict";
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL, activeRunCount, execInChild, readBody, startService } from "../src/wsl/service.mjs";
import { handleExec } from "../src/wsl/exec.mjs";
import { MARKER, pluginIdentity } from "../src/wsl/plugin-copy.mjs";
import { decliningStartFetch, fixture, PENDING, stubStartFetch, toLocal } from "./helpers/wsl-exec-fixture.mjs";

const TOKEN = "service-test-token";

const isExecutable = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

function call(server, { method = "GET", path = "/v1/health", headers = {}, auth = `Bearer ${TOKEN}`, body } = {}) {
  const { port } = server.address();
  const allHeaders = { host: `127.0.0.1:${port}`, ...headers };
  if (auth !== null) allHeaders.authorization = auth;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers: allHeaders }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

function start(execImpl = async () => 0, readToken = () => TOKEN, runsRoot) {
  return startService({ port: 0, readToken, version: "9.9.9", execImpl, runsRoot });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("no token, a wrong token, an Origin header or a foreign Host are refused", async () => {
  const server = await start();
  try {
    const statuses = [
      (await call(server, { auth: null })).status,
      (await call(server, { auth: "Bearer wrong" })).status,
      (await call(server, { headers: { origin: "http://evil.example" } })).status,
      (await call(server, { headers: { host: "evil.example:1234" } })).status,
    ];
    deepEqual(statuses, [401, 401, 403, 403]);
  } finally {
    await close(server);
  }
});

test("a token of equal length that differs is refused without throwing", async () => {
  const server = await start();
  try {
    equal((await call(server, { auth: `Bearer ${"x".repeat(TOKEN.length)}` })).status, 401);
    equal((await call(server, { auth: `Bearer ${TOKEN}` })).status, 200);
  } finally {
    await close(server);
  }
});

test("an unknown protocol gets 426 naming swarm service restart", async () => {
  const server = await start();
  try {
    const res = await call(server, { path: "/v2/health" });
    equal(res.status, 426);
    ok(res.body.includes("swarm service restart"));
  } finally {
    await close(server);
  }
});

test("health reports the protocol, version, host and live exec count", async () => {
  const server = await start();
  try {
    const res = await call(server, { path: `/${PROTOCOL}/health` });
    equal(res.status, 200);
    const health = JSON.parse(res.body);
    deepEqual(Object.keys(health).sort(), ["host", "live", "protocol", "version"]);
    equal(health.protocol, PROTOCOL);
    equal(health.version, "9.9.9");
    equal(health.live, 0);
  } finally {
    await close(server);
  }
});

// A service run dir: runsRoot/<key>/<run>. Active unless `finished`, which writes the terminal summary.
function runDir(runsRoot, name, { finished = false } = {}) {
  const dir = join(runsRoot, "a".repeat(16), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.log"), `{"ev":"run-start","ts":"${new Date().toISOString()}"}\n`);
  if (finished) writeFileSync(join(dir, "summary.json"), JSON.stringify({ finished: new Date().toISOString() }));
  else writeFileSync(join(dir, "heartbeat"), `${new Date().toISOString()} ${process.pid}\n`);
  return dir;
}

test("a restarted service reports an active run dir it is not serving as live", async () => {
  const runsRoot = mkdtempSync(join(tmpdir(), "swarm-svc-runs-"));
  runDir(runsRoot, "run-a");
  const server = await start(undefined, undefined, runsRoot);
  try {
    const health = JSON.parse((await call(server, { path: `/${PROTOCOL}/health` })).body);
    equal(health.live, 1);
  } finally {
    await close(server);
  }
});

test("activeRunCount judges a 60 s old heartbeat by the configured heartbeat, not a 15 s default", () => {
  const runsRoot = mkdtempSync(join(tmpdir(), "swarm-svc-runs-"));
  const dir = runDir(runsRoot, "run-a");
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "heartbeat"), old, old);

  equal(activeRunCount(runsRoot, { heartbeatMs: 120_000 }), 1);
  equal(activeRunCount(runsRoot, { heartbeatMs: 15_000 }), 0);
});

test("a finished run dir is not counted as live", async () => {
  const runsRoot = mkdtempSync(join(tmpdir(), "swarm-svc-runs-"));
  runDir(runsRoot, "run-a", { finished: true });
  const server = await start(undefined, undefined, runsRoot);
  try {
    const health = JSON.parse((await call(server, { path: `/${PROTOCOL}/health` })).body);
    equal(health.live, 0);
  } finally {
    await close(server);
  }
});

test("exec streams lines and ends with the exit code", async () => {
  const execImpl = async (req, { emit }) => {
    emit({ s: "out", line: "hello" });
    emit({ s: "err", line: "warn" });
    return 3;
  };
  const server = await start(execImpl);
  try {
    const body = JSON.stringify({ cmd: "validate", argv: [], cwd: "/", version: "9.9.9", pluginRoot: "C:\\p", configPath: "C:\\c", sessionId: null, repos: [] });
    const res = await call(server, { method: "POST", path: "/v1/exec", body, headers: { "content-type": "application/json" } });
    equal(res.status, 200);
    const lines = res.body.trim().split("\n").map((line) => JSON.parse(line));
    deepEqual(lines, [{ s: "out", line: "hello" }, { s: "err", line: "warn" }, { exit: 3 }]);
  } finally {
    await close(server);
  }
});

test("an empty or whitespace-only token is refused before the service starts", () => {
  for (const token of ["", "  \n"]) {
    throws(() => startService({ port: 0, readToken: () => token, version: "9.9.9" }), /the service token is empty — run swarm service install/);
  }
});

test("a token changed on disk is accepted on the next request and the old one is refused", async () => {
  let current = TOKEN;
  const server = await start(undefined, () => current);
  try {
    equal((await call(server)).status, 200);
    current = "rotated-service-token";
    equal((await call(server)).status, 401);
    equal((await call(server, { auth: `Bearer ${current}` })).status, 200);
  } finally {
    await close(server);
  }
});

test("a blank or unreadable token file refuses with 401 naming swarm service install", async () => {
  let current = TOKEN;
  const server = await start(undefined, () => {
    if (current instanceof Error) throw current;
    return current;
  });
  try {
    for (const next of ["", "  \n", new Error("EACCES")]) {
      current = next;
      const res = await call(server, { auth: `Bearer ${TOKEN}` });
      equal(res.status, 401);
      ok(res.body.includes("swarm service install"));
    }
    current = TOKEN;
    equal((await call(server)).status, 200);
  } finally {
    await close(server);
  }
});

test("an exec body over 64 KB keeps multi-byte argv characters intact", async () => {
  const argv = ["\u2014".repeat(30000), "\u00e9".repeat(30000)];
  let received = null;
  const server = await start(async (req) => {
    received = req.argv;
    return 0;
  });
  try {
    const body = JSON.stringify({ cmd: "validate", argv, cwd: "/", version: "9.9.9", pluginRoot: "C:\\p", configPath: "C:\\c", sessionId: null, repos: [] });
    ok(Buffer.byteLength(body) > 64 * 1024);
    const res = await call(server, { method: "POST", path: "/v1/exec", body, headers: { "content-type": "application/json" } });
    equal(res.status, 200);
    deepEqual(received, argv);
  } finally {
    await close(server);
  }
});

test("a body past the cap resolves to null and stops reading", async () => {
  let pulled = 0;
  async function* chunks() {
    for (let i = 0; i < 10; i += 1) {
      pulled += 1;
      yield Buffer.alloc(4, "a");
    }
  }
  equal(await readBody(chunks(), 40), "a".repeat(40));
  pulled = 0;
  equal(await readBody(chunks(), 8), null);
  equal(pulled, 3);
});

const SLOW_WORKER = fileURLToPath(new URL("./helpers/slow-exec-worker.mjs", import.meta.url));
const EXEC_BODY = JSON.stringify({ cmd: "validate", argv: [], cwd: "/", version: "9.9.9", pluginRoot: "C:\\p", configPath: join(tmpdir(), "swarm-no-such-home", "config.json"), sessionId: null, repos: [] });
const JSON_HEADERS = { "content-type": "application/json" };
const parseLines = (body) => body.trim().split("\n").map((l) => JSON.parse(l));

test("health answers within 2 s while another exec request is being prepared", async () => {
  const configPath = join(process.env.SWARM_HOME, "config.json");
  writeFileSync(configPath, JSON.stringify({ wsl: { distro: "test" } }));
  const server = await start(execInChild({ args: [SLOW_WORKER] }));
  try {
    const started = Date.now();
    const pending = call(server, { method: "POST", path: "/v1/exec", body: EXEC_BODY, headers: JSON_HEADERS });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const probed = Date.now();
    const res = await call(server);

    ok(Date.now() - probed < 2000, `health took ${Date.now() - probed} ms`);
    equal(res.status, 200);
    equal(JSON.parse(res.body).live, 1);
    const exec = await pending;
    ok(Date.now() - started >= 3000, "the injected slow step did not hold the request up");
    equal(exec.status, 200);
    ok("exit" in parseLines(exec.body).at(-1));
  } finally {
    await close(server);
    rmSync(configPath, { force: true });
  }
});

test("a worker's lines reach the client in order, then its exit code", async () => {
  const script = `
    const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    out({ s: "out", line: "one" });
    out({ s: "err", line: "two" });
    out({ s: "out", line: "three" });
    out({ exit: 4 });
  `;
  const server = await start(execInChild({ args: ["-e", script] }));
  try {
    const res = await call(server, { method: "POST", path: "/v1/exec", body: EXEC_BODY, headers: JSON_HEADERS });
    deepEqual(parseLines(res.body), [
      { s: "out", line: "one" }, { s: "err", line: "two" }, { s: "out", line: "three" }, { exit: 4 },
    ]);
  } finally {
    await close(server);
  }
});

test("a client that leaves mid-stream gets its worker one SIGTERM", async () => {
  const signals = [];
  const spawnImpl = (command, args, options) => {
    const child = spawn(command, args, options);
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      signals.push(signal);
      return kill(signal);
    };
    return child;
  };
  const script = `
    process.stdout.write(JSON.stringify({ s: "out", line: "started" }) + "\\n");
    setTimeout(() => process.exit(0), 10000);
  `;
  const server = await start(execInChild({ args: ["-e", script], spawnImpl }));
  try {
    const { port } = server.address();
    await new Promise((resolve) => {
      const req = request({
        host: "127.0.0.1", port, method: "POST", path: "/v1/exec",
        headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, ...JSON_HEADERS },
      }, (res) => {
        res.once("data", () => {
          req.destroy();
          resolve();
        });
      });
      req.on("error", () => {});
      req.end(EXEC_BODY);
    });
    const deadline = Date.now() + 5000;
    while (signals.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    deepEqual(signals, ["SIGTERM"]);
  } finally {
    await close(server);
  }
});

test("a worker that dies without an exit line is reported as exit 1 with its stderr", async () => {
  const server = await start(execInChild({ args: ["-e", 'console.error("boom"); process.exit(9);'] }));
  try {
    const res = await call(server, { method: "POST", path: "/v1/exec", body: EXEC_BODY, headers: JSON_HEADERS });
    const lines = parseLines(res.body);
    equal(lines.at(-1).exit, 1);
    ok(/exec worker exited with code 9: boom/.test(lines[0].line), res.body);
  } finally {
    await close(server);
  }
});

test("a forward with a new plugin hash re-syncs the copy before the engine spawns; a matching hash reuses it", async () => {
  const f = fixture();
  const engine = join(f.pluginRoot, "scripts", "swarm.mjs");
  writeFileSync(engine, "// first");
  const spawned = [];
  const spawnEngine = async ({ args }) => {
    const copy = dirname(dirname(args[0]));
    const launcher = join(copy, "bin", "swarm");
    spawned.push({
      copy: basename(copy),
      complete: existsSync(join(copy, MARKER)),
      pending: existsSync(join(copy, PENDING)),
      launcher: existsSync(launcher),
      executable: isExecutable(launcher),
      engine: readFileSync(args[0], "utf8"),
    });
    return 0;
  };
  const server = await startService({
    port: 0, readToken: () => TOKEN, version: "9.9.9",
    execImpl: (req, io) => handleExec(req, { ...io, toLocal, inPlace: () => false, spawnEngine, _startFetch: stubStartFetch }),
  });
  const forward = async (version) => {
    const body = JSON.stringify({ cmd: "models", argv: [], cwd: f.logical, version, pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: [] });
    const res = await call(server, { method: "POST", path: "/v1/exec", body, headers: { "content-type": "application/json" } });
    equal(res.status, 200);
    deepEqual(parseLines(res.body).pop(), { exit: 0 }, res.body);
  };
  try {
    const first = pluginIdentity(f.pluginRoot);
    await forward(first);
    writeFileSync(engine, "// second, edited");
    await forward(first);
    const second = pluginIdentity(f.pluginRoot);
    await forward(second);
    deepEqual(spawned, [
      { copy: first, complete: true, pending: false, launcher: true, executable: true, engine: "// first" },
      { copy: first, complete: true, pending: false, launcher: true, executable: true, engine: "// first" },
      { copy: second, complete: true, pending: false, launcher: true, executable: true, engine: "// second, edited" },
    ]);
  } finally {
    await close(server);
  }
});

test("a declining in-distro fetch leaves the copy pending, recorded, and still serves the forward", async () => {
  const f = fixture();
  const engine = join(f.pluginRoot, "scripts", "swarm.mjs");
  writeFileSync(engine, "// pending engine");
  const spawned = [];
  const spawnEngine = async ({ args }) => {
    const copy = dirname(dirname(args[0]));
    spawned.push({
      copy,
      complete: existsSync(join(copy, MARKER)),
      pending: existsSync(join(copy, PENDING)),
      launcher: existsSync(join(copy, "bin", "swarm")),
      engine: readFileSync(args[0], "utf8"),
    });
    return 0;
  };
  const server = await startService({
    port: 0, readToken: () => TOKEN, version: "9.9.9",
    execImpl: (req, io) => handleExec(req, { ...io, toLocal, inPlace: () => false, spawnEngine, _startFetch: decliningStartFetch }),
  });
  try {
    const body = JSON.stringify({ cmd: "models", argv: [], cwd: f.logical, version: pluginIdentity(f.pluginRoot), pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: [] });
    const res = await call(server, { method: "POST", path: "/v1/exec", body, headers: { "content-type": "application/json" } });
    equal(res.status, 200);
    deepEqual(parseLines(res.body).pop(), { exit: 0 }, res.body);
  } finally {
    await close(server);
  }

  equal(spawned.length, 1);
  const [served] = spawned;
  equal(served.engine, "// pending engine", "a pending copy still serves forwarded work from its engine");
  equal(served.complete, false, "a copy without an executable launcher is never marked complete");
  equal(served.launcher, false);
  equal(served.pending, true, "a fetch that has not landed leaves the copy pending");

  const record = JSON.parse(readFileSync(join(served.copy, PENDING), "utf8"));
  deepEqual(Object.keys(record).sort(), ["attempt", "fetchDir", "key", "stateRoot"]);
  equal(typeof record.attempt, "number");
  equal(/^[0-9a-f]{12}$/.test(record.key), true, record.key);
  ok(isAbsolute(record.stateRoot), record.stateRoot);
  // The state-root contract spells both paths with "/" whatever the host, so compare them that way.
  const slashed = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  equal(slashed(record.fetchDir), `${slashed(record.stateRoot)}/fetch/${record.key}`);
});
