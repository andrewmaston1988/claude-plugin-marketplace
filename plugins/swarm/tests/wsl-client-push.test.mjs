import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TOKEN, cfgFor, fakeSpawn, root, writeToken } from "./helpers/wsl-client-fixture.mjs";
import { forward } from "../src/wsl/client.mjs";
import { startService } from "../src/wsl/service.mjs";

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

function serve(execImpl) {
  return startService({ port: 0, cloneRoot: root(), runsRoot: root(), readToken: () => TOKEN, version: "0.1.0", execImpl });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test("a registration PUT that fails once on a dead socket is retried and the push succeeds", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  let seen;
  const server = await serve(async (req) => {
    seen = req;
    return 0;
  });
  const previous = process.cwd();
  process.chdir(dir);
  const realFetch = globalThis.fetch;
  let puts = 0;
  const fetchImpl = (url, init) => {
    if (init?.method === "PUT" && ++puts === 1) {
      return Promise.reject(Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }));
    }
    return realFetch(url, init);
  };
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      fetchImpl,
      out: () => {},
      err: () => {},
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 0);
    equal(puts, 2);
    equal(seen.repos.length, 1);
    equal(seen.repos[0].logical, canon(repo));
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a push that fails twice prints the transport cause code", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  const previous = process.cwd();
  process.chdir(dir);
  const realFetch = globalThis.fetch;
  let puts = 0;
  const fetchImpl = (url, init) => {
    if (init?.method === "PUT") {
      puts += 1;
      return Promise.reject(Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }));
    }
    return realFetch(url, init);
  };
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      fetchImpl,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 1);
    match(stderr.join("\n"), /UND_ERR_SOCKET/);
    equal(puts, 2);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a non-transient registration error is not retried", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  const previous = process.cwd();
  process.chdir(dir);
  const realFetch = globalThis.fetch;
  let puts = 0;
  const fetchImpl = (url, init) => {
    if (init?.method === "PUT") {
      puts += 1;
      return Promise.reject(Object.assign(new Error("registration refused"), { cause: { code: "ERR_INVALID_ARG_TYPE" } }));
    }
    return realFetch(url, init);
  };
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      fetchImpl,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 1);
    equal(puts, 1);
    match(stderr.join("\n"), /registration refused \(ERR_INVALID_ARG_TYPE\)/);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a double registration failure keeps the first error reachable", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  const previous = process.cwd();
  process.chdir(dir);
  const realFetch = globalThis.fetch;
  const first = Object.assign(new Error("fetch failed"), { cause: { code: "ECONNRESET" } });
  const second = Object.assign(new Error("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } });
  let puts = 0;
  const fetchImpl = (url, init) => {
    if (init?.method === "PUT") {
      puts += 1;
      return Promise.reject(puts === 1 ? first : second);
    }
    return realFetch(url, init);
  };
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      fetchImpl,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 1);
    equal(puts, 2);
    equal(second.firstError, first);
    equal(second.cause?.code, "UND_ERR_SOCKET");
    match(stderr.join("\n"), /ECONNRESET/);
    match(stderr.join("\n"), /UND_ERR_SOCKET/);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a snapshot push that fails once on a reset connection is retried and the run proceeds", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  const previous = process.cwd();
  process.chdir(dir);
  let pushes = 0;
  const remoteGit = async () => {
    if (++pushes === 1) throw new Error("error: RPC failed; curl 56 Recv failure: Connection was reset");
  };
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      remoteGit,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 0, stderr.join("\n"));
    equal(pushes, 2);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a snapshot push that fails twice keeps the first transport failure", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  const previous = process.cwd();
  process.chdir(dir);
  const first = new Error("error: RPC failed; curl 56 Recv failure: Connection was reset");
  const second = new Error("error: RPC failed; curl 7 Failed to connect: Connection timed out");
  let pushes = 0;
  const remoteGit = async () => {
    pushes += 1;
    throw pushes === 1 ? first : second;
  };
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      remoteGit,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 1);
    equal(pushes, 2);
    equal(second.firstError, first);
    match(stderr.join("\n"), /Connection was reset/);
    match(stderr.join("\n"), /Connection timed out/);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});

test("a rejected snapshot push is not retried", async () => {
  const home = writeToken();
  const dir = join(root(), "repo");
  const repo = makeRepo(dir, { "sweep.json": JSON.stringify({ cwd: dir, tasks: [] }) + "\n" });
  const server = await serve(async () => 0);
  const previous = process.cwd();
  process.chdir(dir);
  let pushes = 0;
  const remoteGit = async () => {
    pushes += 1;
    throw new Error("! [rejected]        snapshot -> snapshot (non-fast-forward)");
  };
  const stderr = [];
  try {
    const { spawnImpl } = fakeSpawn();
    const code = await forward("run", [join(repo, "sweep.json")], {
      cfg: cfgFor(server.address().port),
      env: { ...process.env, SWARM_HOME: home },
      spawnImpl,
      remoteGit,
      out: () => {},
      err: (line) => stderr.push(line),
      resolveManifestRef: (ref) => ({ path: ref, source: "path" }),
      parseArgsFlag: () => undefined,
    });
    equal(code, 1);
    equal(pushes, 1);
    match(stderr.join("\n"), /non-fast-forward/);
  } finally {
    process.chdir(previous);
    await close(server);
  }
});
