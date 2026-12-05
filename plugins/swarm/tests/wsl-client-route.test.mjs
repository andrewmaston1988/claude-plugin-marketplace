import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { routeRequest } from "../src/wsl/client.mjs";
import { writeWslRecord } from "../src/wsl/push-back.mjs";
import { winToWsl } from "../src/wsl/paths.mjs";
import { startService } from "../src/wsl/service.mjs";

const TOKEN = "client-test-token";

function root() {
  return mkdtempSync(join(tmpdir(), "swarm-client-"));
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function makeRepo(dir, files = {}) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "init"]);
  return dir;
}

function writeToken() {
  const home = root();
  writeFileSync(join(home, "wsl-token"), `${TOKEN}\n`);
  return home;
}

function cfgFor(port) {
  return { wsl: { distro: "my-distro", port } };
}

function fakeSpawn() {
  const calls = [];
  const spawnImpl = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  };
  return { calls, spawnImpl };
}

async function withPlatform(value, body) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value });
  try {
    return await body();
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

function serve(execImpl) {
  return startService({ port: 0, readToken: () => TOKEN, version: "0.1.0", execImpl });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("a run started in WSL is refused from another distro by name, and nothing is sent", async () => {
  const runDir = join(root(), "run");
  writeWslRecord(runDir, { host: "wsl:my-distro" });
  const repo = makeRepo(join(root(), "repo"));
  const manifest = join(repo, "sweep.json");
  writeFileSync(manifest, JSON.stringify({ resultsDir: runDir, tasks: [] }));
  let sent = 0;
  const { spawnImpl, calls } = fakeSpawn();
  await withPlatform("linux", () => rejects(routeRequest("run", [manifest], {
    cfg: cfgFor(7332),
    env: { WSL_DISTRO_NAME: "other-distro" },
    spawnImpl,
    fetchImpl: async () => {
      sent += 1;
      throw new Error("nothing is sent to another distro");
    },
    out: () => {},
    err: () => {},
    parseArgsFlag: () => undefined,
  }), /wsl\.distro/));
  equal(sent, 0);
  equal(calls.length, 0);
});

test("a run started on Windows is refused from WSL, and the local engine never runs", async () => {
  const runDir = join(root(), "run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "state.json"), "{}\n");
  const repo = makeRepo(join(root(), "repo"));
  const manifest = join(repo, "sweep.json");
  writeFileSync(manifest, JSON.stringify({ resultsDir: runDir, tasks: [] }));
  const stderr = [];
  const { spawnImpl, calls } = fakeSpawn();
  const code = await withPlatform("linux", () => routeRequest("run", [manifest], {
    cfg: cfgFor(7332),
    env: { WSL_DISTRO_NAME: "my-distro" },
    spawnImpl,
    out: () => {},
    err: (line) => stderr.push(line),
    parseArgsFlag: () => undefined,
  }));
  equal(code, 1);
  match(stderr.join("\n"), /this run started on windows; resume it from a Windows session/);
  equal(calls.length, 0);
});

test("a malformed SWARM_PATH_MAP makes routeRequest throw for run, not forward", async () => {
  const repo = makeRepo(join(root(), "repo"));
  const manifest = join(repo, "sweep.json");
  writeFileSync(manifest, JSON.stringify({ tasks: [] }));
  let sent = 0;
  await rejects(routeRequest("run", [manifest], {
    cfg: cfgFor(7332),
    env: { SWARM_PATH_MAP: "{not json" },
    fetchImpl: async () => {
      sent += 1;
      throw new Error("nothing is sent");
    },
    out: () => {},
    err: () => {},
    parseArgsFlag: () => undefined,
  }), /SWARM_PATH_MAP is not valid JSON/);
  equal(sent, 0);
});

test("mcp set is never forwarded, and mcp list still is", async () => {
  const home = writeToken();
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl, calls } = fakeSpawn();
    const env = { ...process.env, SWARM_HOME: home };
    const cfg = cfgFor(server.address().port);
    const fetchImpl = async () => {
      throw new Error("mcp set must not reach the service");
    };
    equal(await withPlatform("win32", () => routeRequest("mcp", ["set", "--off", "a"], { cfg, env, spawnImpl, fetchImpl, out: () => {}, err: () => {} })), null);
    equal(calls.length, 0);
    equal(await withPlatform("win32", () => routeRequest("mcp", ["list"], { cfg, env, spawnImpl, out: () => {}, err: () => {} })), 0);
    equal(seen.cmd, "mcp");
    deepEqual(seen.argv, ["list"]);
  } finally {
    await close(server);
  }
});

test("plugins set is never forwarded, and plugins list is, so the roster shown is the distro's", async () => {
  const home = writeToken();
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl, calls } = fakeSpawn();
    const env = { ...process.env, SWARM_HOME: home };
    const cfg = cfgFor(server.address().port);
    const fetchImpl = async () => {
      throw new Error("plugins set must not reach the service");
    };
    equal(await withPlatform("win32", () => routeRequest("plugins", ["set", "--off", "a@m"], { cfg, env, spawnImpl, fetchImpl, out: () => {}, err: () => {} })), null);
    equal(calls.length, 0);
    equal(await withPlatform("win32", () => routeRequest("plugins", ["list"], { cfg, env, spawnImpl, out: () => {}, err: () => {} })), 0);
    equal(seen.cmd, "plugins");
    deepEqual(seen.argv, ["list"]);
  } finally {
    await close(server);
  }
});

test("prune of a run started on Windows runs locally and sends nothing", async () => {
  const runDir = join(root(), "run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "state.json"), "{}\n");
  const { spawnImpl, calls } = fakeSpawn();
  const code = await withPlatform("win32", () => routeRequest("prune", [runDir], {
    cfg: cfgFor(7332),
    env: {},
    spawnImpl,
    fetchImpl: async () => {
      throw new Error("nothing is sent for a local prune");
    },
    out: () => {},
    err: () => {},
  }));
  equal(code, null);
  equal(calls.length, 0);
});

test("prune of a run started on Windows is refused from WSL, and nothing is sent", async () => {
  const runDir = join(root(), "run");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "state.json"), "{}\n");
  const stderr = [];
  const { spawnImpl, calls } = fakeSpawn();
  const code = await withPlatform("linux", () => routeRequest("prune", [runDir], {
    cfg: cfgFor(7332),
    env: { WSL_DISTRO_NAME: "my-distro" },
    spawnImpl,
    out: () => {},
    err: (line) => stderr.push(line),
  }));
  equal(code, 1);
  match(stderr.join("\n"), /this run started on windows; resume it from a Windows session/);
  equal(calls.length, 0);
});

test("ask of a run started in WSL forwards to the service", async () => {
  const home = writeToken();
  const runDir = join(root(), "run");
  writeWslRecord(runDir, { host: "wsl:my-distro" });
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await withPlatform("win32", () => routeRequest("ask", [runDir, "task-1", "why?"], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
    }));
    equal(code, 0);
    equal(seen.cmd, "ask");
    deepEqual(seen.argv, [winToWsl(runDir), "task-1", "why?"]);
  } finally {
    await close(server);
  }
});

test("help is never routed, even with an invalid config.json in place", async () => {
  const home = root();
  writeFileSync(join(home, "config.json"), "{");
  const previous = process.env.SWARM_HOME;
  process.env.SWARM_HOME = home;
  try {
    equal(await routeRequest("help", [], { out: () => {}, err: () => {} }), null);
  } finally {
    process.env.SWARM_HOME = previous;
  }
});
