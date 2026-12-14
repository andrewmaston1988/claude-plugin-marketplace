import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { enginePath } from "../src/config.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { forward } from "../src/wsl/client.mjs";
import { winToWsl } from "../src/wsl/paths.mjs";
import { pluginIdentity } from "../src/wsl/plugin-copy.mjs";
import { startService } from "../src/wsl/service.mjs";

const TOKEN = "client-test-token";
const PLUGIN_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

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

function canon(dir) {
  return realpathSync.native(dir).replace(/\\/g, "/");
}

function writeToken() {
  const home = root();
  writeFileSync(join(home, "wsl-token"), `${TOKEN}\n`);
  return home;
}

function cfgFor(port) {
  return { wsl: { distro: "my-distro", port } };
}

const HIDDEN_START = ["/c", "start", "", "/b", "wsl.exe"];
const HOLD_ARGS = ["-d", "my-distro", "--exec", "/bin/sh", "-c", 'exec "$HOME/.local/bin/swarm-service" service hold'];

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

// A wsl.exe child whose spawn fails: the error reaches the listener as soon as it attaches.
function failingSpawn(message) {
  const calls = [];
  const spawnImpl = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    child.unref = () => {};
    child.on = (event, listener) => {
      if (event === "error") listener(new Error(message));
      return child;
    };
    return child;
  };
  return { calls, spawnImpl };
}

function serve(execImpl) {
  return startService({ port: 0, cloneRoot: root(), runsRoot: root(), readToken: () => TOKEN, version: "0.1.0", execImpl });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("forward sends a run with /mnt paths, the session id and repos, and returns the exit code", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const manifest = join(repo, "sweep.json");
  let seen;
  const server = await serve(async (req, { emit }) => {
    seen = req;
    emit({ s: "out", line: "resultsDir: /mnt/c/Users/a/.swarm/runs/x" });
    return 2;
  });
  const previous = process.cwd();
  process.chdir(dir);
  try {
    const { spawnImpl, calls } = fakeSpawn();
    const code = await forward("run", [manifest], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home, CLAUDE_CODE_SESSION_ID: "sess-1" },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 2);
    equal(seen.cmd, "run");
    equal(seen.argv[0], winToWsl(manifest));
    equal(seen.sessionId, "sess-1");
    equal(seen.repos.length, 1);
    equal(seen.repos[0].logical, canon(repo));
    equal(calls[0].args.includes("--exec"), true);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a relative results dir is forwarded absolute", async () => {
  const home = writeToken();
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl } = fakeSpawn();
    await forward("prune", ["runs/x"], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(seen.argv[0], winToWsl(resolve(process.cwd(), "runs/x")));
  } finally {
    await close(server);
  }
});

test("ask maps the run dir and forwards a question that starts with a drive path as typed", async () => {
  const home = writeToken();
  const runDir = join(root(), "run");
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl } = fakeSpawn();
    await forward("ask", [runDir, "task-1", "C:\\logs\\x.txt why?"], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    deepEqual(seen.argv, [winToWsl(runDir), "task-1", "C:\\logs\\x.txt why?"]);
  } finally {
    await close(server);
  }
});

test("forward resolves a registry name before sending", async () => {
  const home = writeToken();
  const repo = makeRepo(join(root(), "repo"), { "review-sweep.json": '{"tasks":[]}\n' });
  const manifest = join(repo, "review-sweep.json");
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl } = fakeSpawn();
    await forward("run", ["review-sweep"], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: () => ({ path: manifest, source: "scope" }),
      parseArgsFlag: () => undefined,
    });
    equal(seen.argv[0], winToWsl(manifest));
  } finally {
    await close(server);
  }
});

test("streamed /mnt paths come back as Windows paths and watch: points at the local engine", async () => {
  const home = writeToken();
  const server = await serve(async (_req, { emit }) => {
    emit({ s: "out", line: "resultsDir: /mnt/c/Users/a/.swarm/runs/x" });
    emit({ s: "out", line: "watch:      node /home/ubuntu/.swarm/plugin/0.1.0/scripts/swarm.mjs status /mnt/c/Users/a/.swarm/runs/x --watch" });
    emit({ s: "err", line: "failed in /mnt/d/src" });
    return 0;
  });
  const stdout = [];
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("status", [], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 0);
    deepEqual(stdout, [
      "resultsDir: C:\\Users\\a\\.swarm\\runs\\x",
      `watch:      node ${enginePath()} status C:\\Users\\a\\.swarm\\runs\\x --watch`,
    ]);
    deepEqual(stderr, ["failed in D:\\src"]);
  } finally {
    await close(server);
  }
});

test("a resultsDir or watch line whose path has a space translates all of it", async () => {
  const home = writeToken();
  const server = await serve(async (_req, { emit }) => {
    emit({ s: "out", line: "resultsDir: /mnt/c/Users/First Last/.swarm/runs/x" });
    emit({ s: "out", line: "watch:      node /home/ubuntu/.swarm/plugin/0.1.0/scripts/swarm.mjs status /mnt/c/Users/First Last/.swarm/runs/x --watch" });
    return 0;
  });
  const stdout = [];
  try {
    const { spawnImpl } = fakeSpawn();
    await forward("status", [], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: (line) => stdout.push(line),
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    deepEqual(stdout, [
      "resultsDir: C:\\Users\\First Last\\.swarm\\runs\\x",
      `watch:      node ${enginePath()} status C:\\Users\\First Last\\.swarm\\runs\\x --watch`,
    ]);
  } finally {
    await close(server);
  }
});

test("the forwarded version is this plugin's identity, not its package version", async () => {
  const home = writeToken();
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  try {
    const { spawnImpl } = fakeSpawn();
    await forward("status", [], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(seen.version, pluginIdentity(PLUGIN_ROOT));
  } finally {
    await close(server);
  }
});

test("an unreachable service exits 1 naming the start command and never runs locally", async () => {
  const home = writeToken();
  const server = await serve();
  const port = server.address().port;
  await close(server);
  const stderr = [];
  const { spawnImpl, calls } = fakeSpawn();
  const code = await forward("run", ["sweep.json"], {
    cfg: cfgFor(port),
    env: { ...process.env, SWARM_HOME: home },
    spawnImpl,
    out: () => {},
    err: (line) => stderr.push(line),
    sleep: async () => {},
    resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
    parseArgsFlag: () => undefined,
  });
  equal(code, 1);
  match(stderr.join("\n"), /wsl\.exe -d my-distro -- systemctl --user start swarm-service/);
  equal(calls.length, 1);
  deepEqual(calls[0].args, ["-d", "my-distro", "--", "systemctl", "--user", "start", "swarm-service"]);
});

test("a missing token exits 1 naming swarm service install", async () => {
  const stderr = [];
  const code = await forward("run", ["sweep.json"], {
    cfg: cfgFor(7332),
    env: { ...process.env, SWARM_HOME: root() },
    fetchImpl: async () => {
      throw new Error("fetch must not run without a token");
    },
    out: () => {},
    err: (line) => stderr.push(line),
    resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
    parseArgsFlag: () => undefined,
  });
  equal(code, 1);
  match(stderr.join("\n"), /swarm service install/);
});

test("an empty token file exits 1 naming swarm service install, and nothing is sent", async () => {
  const home = root();
  writeFileSync(join(home, "wsl-token"), "  \n");
  const stderr = [];
  const code = await forward("run", ["sweep.json"], {
    cfg: cfgFor(7332),
    env: { ...process.env, SWARM_HOME: home },
    fetchImpl: async () => {
      throw new Error("fetch must not run with an empty token");
    },
    out: () => {},
    err: (line) => stderr.push(line),
    resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
    parseArgsFlag: () => undefined,
  });
  equal(code, 1);
  match(stderr.join("\n"), /is empty — run swarm service install/);
});

test("host windows from the distro reaches the local engine, which refuses it", async () => {
  const repo = makeRepo(join(root(), "repo"));
  const manifest = join(repo, "sweep.json");
  writeFileSync(manifest, JSON.stringify({ host: "windows", tasks: [{ id: "a", prompt: "look" }] }));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux" });
  try {
    const { status, stderr } = await runCliInProcess(["run", manifest], {
      cwd: repo,
      env: { WSL_DISTRO_NAME: "my-distro" },
      config: { wsl: { distro: "my-distro" } },
    });
    match(stderr, /dispatch this manifest from a Windows session/);
    equal(status, 1);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test("wsl off: dispatch is unchanged", async () => {
  const repo = makeRepo(join(root(), "repo"));
  const manifest = join(repo, "empty.json");
  writeFileSync(manifest, JSON.stringify({ tasks: [] }));
  const realFetch = globalThis.fetch;
  let serviceCalls = 0;
  globalThis.fetch = (url, init) => {
    if (String(url).startsWith("http://127.0.0.1:")) {
      serviceCalls += 1;
      return Promise.reject(new Error("the WSL service must not be called with wsl off"));
    }
    return realFetch(url, init);
  };
  try {
    const { status, stderr } = await runCliInProcess(["run", manifest], { cwd: repo, config: {} });
    equal(status, 1);
    match(stderr, /manifest must contain a non-empty 'tasks' array/);
    equal(serviceCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the run keepalive starts through the distro shim that service install writes", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  try {
    const { spawnImpl, calls } = fakeSpawn();
    await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(calls.length, 1);
    deepEqual(calls[0].args, [...HIDDEN_START, ...HOLD_ARGS]);
  } finally {
    await close(server);
  }
});

// A detached wsl.exe opens a visible console window on every forwarded command; an attached one
// dies with the client. Measured: only `cmd /c start /b` both survives and stays hidden.
test("the keepalive launches hidden through start /b, never as a detached wsl.exe", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  try {
    const { spawnImpl, calls } = fakeSpawn();
    await forward("validate", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(calls[0].file, "cmd.exe");
    deepEqual(calls[0].args, [...HIDDEN_START, ...HOLD_ARGS]);
    equal(calls[0].options.detached, undefined);
    equal(calls[0].options.windowsHide, true);
  } finally {
    await close(server);
  }
});

test("every forwarded command holds the distro before its request is sent, not only a run", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const { spawnImpl, calls } = fakeSpawn();
  let heldAtExec = null;
  const server = await serve(async () => {
    heldAtExec = calls.length;
    return 0;
  });
  try {
    await forward("validate", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(heldAtExec, 1);
    deepEqual(calls[0].args, [...HIDDEN_START, ...HOLD_ARGS]);
  } finally {
    await close(server);
  }
});

// A fetch seam for a service that drops a run's stream: health answers, the `run` exec yields `lines`
// then throws, and a later exec (the fallback) is a `wait` that reports `waitExit`. No network.
function droppingService({ lines, error = "terminated", waitExit = 5 }) {
  const execs = [];
  const ok = () => ({ ok: true, text: async () => "" });
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/health")) return ok();
    const request = JSON.parse(init.body);
    execs.push(request);
    return {
      ...ok(),
      body: (async function* () {
        if (request.cmd === "run") {
          for (const line of lines) yield new TextEncoder().encode(line + "\n");
          throw new Error(error);
        }
        yield new TextEncoder().encode(JSON.stringify({ exit: waitExit }) + "\n");
      })(),
    };
  };
  return { execs, fetchImpl };
}

test("a run stream that drops after its resultsDir line follows the run with a forwarded wait", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = droppingService({
    lines: [JSON.stringify({ s: "out", line: "resultsDir: /mnt/c/Users/a/.swarm/runs/x" })],
  });
  const stderr = [];
  const { spawnImpl } = fakeSpawn();
  const code = await forward("run", ["sweep.json"], {
    cfg: cfgFor(7332),
    env: { ...process.env, SWARM_HOME: home },
    fetchImpl,
    spawnImpl,
    out: () => {},
    err: (line) => stderr.push(line),
    resolveManifestRef: () => null,
    parseArgsFlag: () => undefined,
  });
  equal(code, 5);
  deepEqual(execs.map((e) => e.cmd), ["run", "wait"]);
  deepEqual(execs[1].argv, ["/mnt/c/Users/a/.swarm/runs/x"]);
  deepEqual(stderr, ["swarm: lost the WSL service stream — the run continues in WSL; following it with swarm wait C:\\Users\\a\\.swarm\\runs\\x"]);
});

test("a run stream that drops before any resultsDir line keeps the old error and exits 1", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = droppingService({
    lines: [JSON.stringify({ s: "out", line: "hello" })],
  });
  const stderr = [];
  const { spawnImpl } = fakeSpawn();
  const code = await forward("run", ["sweep.json"], {
    cfg: cfgFor(7332),
    env: { ...process.env, SWARM_HOME: home },
    fetchImpl,
    spawnImpl,
    out: () => {},
    err: (line) => stderr.push(line),
    resolveManifestRef: () => null,
    parseArgsFlag: () => undefined,
  });
  equal(code, 1);
  deepEqual(execs.map((e) => e.cmd), ["run"]);
  deepEqual(stderr, ["swarm: the WSL service ended the stream without an exit code"]);
});

test("a keepalive that cannot start prints the reinstall hint and keeps the run's exit code", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 3);
  const stderr = [];
  try {
    const { spawnImpl } = failingSpawn("spawn wsl.exe ENOENT");
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 3);
    deepEqual(stderr, ["swarm: the WSL keepalive could not start (spawn wsl.exe ENOENT) — run swarm service install"]);
  } finally {
    await close(server);
  }
});
