import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, fixture, git } from "./helpers/wsl-exec-fixture.mjs";
import { runsKeyFor, swarmHome } from "../src/config.mjs";
import { realRepoToplevel } from "../src/manifest-leaf-guard.mjs";
import { stopPath } from "../src/results.mjs";
import { renderStatus } from "../src/results-render.mjs";
import { readRun } from "../src/runlog.mjs";
import { readWslRecord, writeWslRecord } from "../src/wsl-record.mjs";
import { MIRROR_MARK, mirrorRuns, stopMirroredRun } from "../src/wsl/run-mirror.mjs";
import { serviceRunDir, serviceRunsRoot } from "../src/wsl/run-dirs.mjs";
import { startService } from "../src/wsl/service.mjs";

const TOKEN = "rundir-test-token";

const serve = (runsRoot) => startService({ port: 0, cloneRoot: mkdtempSync(join(tmpdir(), "swarm-rundir-clones-")), runsRoot, readToken: () => TOKEN, version: "0.1.0", execImpl: async () => 0 });
const baseOf = (server) => `http://127.0.0.1:${server.address().port}/v1`;
const close = (server) => new Promise((resolve) => server.close(resolve));
// A fresh service runs root and a requester run dir that does not exist yet.
const runDirs = () => ({
  runsRoot: mkdtempSync(join(tmpdir(), "swarm-rundir-runs-")),
  requesterDir: join(mkdtempSync(join(tmpdir(), "swarm-rundir-req-")), "sweep-1"),
});

// A fetch that counts the run files it downloads, so an unchanged file can be shown not to move.
function countingFetch() {
  const fetched = [];
  const impl = (url, init) => {
    if (!url.endsWith("/runs")) fetched.push(url);
    return fetch(url, init);
  };
  return { fetched, impl };
}

// A raw request, so a path is sent exactly as written: fetch would normalise `..` away.
function raw(server, path, { auth = `Bearer ${TOKEN}`, method = "GET" } = {}) {
  const { port } = server.address();
  const headers = { host: `127.0.0.1:${port}` };
  if (auth) headers.authorization = auth;
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

// A finished run as the service files it: on its own disk, recording the requester's spelling.
function serviceRun(runsRoot, requesterDir) {
  const dir = serviceRunDir(requesterDir, runsRoot);
  mkdirSync(join(dir, "results"), { recursive: true });
  const ts = new Date().toISOString();
  writeFileSync(join(dir, "run.log"), [
    { ts, event: "run-start", tasks: [{ id: "one", deps: [] }] },
    { ts, event: "task-done", id: "one", status: "done" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ finished: ts, tasks: [{ id: "one", status: "done" }] }));
  writeFileSync(join(dir, "results", "one.json"), JSON.stringify({ id: "one", status: "done", output: "hello" }));
  writeWslRecord(dir, { host: "wsl", requester: requesterDir, pathMap: [], pushed: {}, failures: [] });
  return dir;
}

test("a forwarded run is filed on the service's disk and reaches the requester only through the service", async () => {
  const f = fixture();
  // The engine stub writes its run where the staged manifest says, as the real engine does.
  const stub = `
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const dir = JSON.parse(readFileSync(process.argv[3], "utf8")).resultsDir;
    mkdirSync(join(dir, "results"), { recursive: true });
    const ts = new Date().toISOString();
    writeFileSync(join(dir, "run.log"), JSON.stringify({ ts, event: "run-start", tasks: [{ id: "one", deps: [] }] }) + "\\n");
    console.log("resultsDir: " + dir);
    writeFileSync(join(dir, "results", "one.json"), JSON.stringify({ id: "one", output: "from wsl" }));
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ finished: ts, tasks: [{ id: "one", status: "done" }] }));
  `;
  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], stub });
  equal(code, 0, JSON.stringify(lines));

  const keys = readdirSync(serviceRunsRoot());
  equal(keys.length, 1, "the run was not filed under the service's runs root");
  const [name] = readdirSync(join(serviceRunsRoot(), keys[0]));
  const serviceDir = join(serviceRunsRoot(), keys[0], name);
  const { requester } = readWslRecord(serviceDir);
  match(requester, /[\\/]output[\\/]/);
  equal(serviceRunDir(requester, serviceRunsRoot()), serviceDir);
  equal(existsSync(requester), false, "the requester's dir was written outside the service");

  const server = await serve(serviceRunsRoot());
  try {
    const { mirrored, skipped } = await mirrorRuns({ base: baseOf(server), token: TOKEN, fetchImpl: fetch });
    deepEqual(skipped, []);
    deepEqual(mirrored, [requester]);
  } finally {
    await close(server);
  }
  equal(readFileSync(join(requester, "results", "one.json"), "utf8"), readFileSync(join(serviceDir, "results", "one.json"), "utf8"));
  const run = readRun(requester);
  ok(run.finishedMs, "the mirrored run does not read as finished");
  deepEqual(run.tasks.map((t) => t.id), ["one"]);
});

test("a run forwarded from a git worktree is filed under the repo's main checkout, as on Windows", async () => {
  const f = fixture();
  const worktree = join(f.base, "wt").replace(/\\/g, "/");
  git(f.logical, ["worktree", "add", "-q", "--detach", worktree]);
  writeFileSync(join(worktree, "m.json"), JSON.stringify({ tasks: [{ id: "one", prompt: "Test" }] }));
  // The requester names the worktree as the repo and the main checkout as its origin (client.mjs pushRepos).
  f.repos = [{ ...f.repos[0], logical: worktree }];
  const stub = `
    import { mkdirSync, readFileSync } from "node:fs";
    const dir = JSON.parse(readFileSync(process.argv[3], "utf8")).resultsDir;
    mkdirSync(dir, { recursive: true });
    console.log("resultsDir: " + dir);
  `;
  const { code, lines } = await call(f, { cmd: "run", argv: ["m.json"], cwd: worktree, stub });
  equal(code, 0, JSON.stringify(lines));

  // The key a Windows-local run of this manifest gets: the main worktree, via `git worktree list`.
  const expected = join(swarmHome(), "output", runsKeyFor(realRepoToplevel(worktree)), "m-1");
  // Looked up by name: the runs root also holds the earlier tests' runs.
  const serviceDir = serviceRunDir(expected, serviceRunsRoot());
  ok(existsSync(serviceDir), `the run was not filed under the main checkout: ${JSON.stringify(lines)}`);
  equal(readWslRecord(serviceDir).requester, expected);
});

test("the mirror fetches only files that changed, and drops files the service no longer lists", async () => {
  const { runsRoot, requesterDir } = runDirs();
  const dir = serviceRun(runsRoot, requesterDir);
  writeFileSync(join(dir, "results", "gone.json"), "{}");
  const server = await serve(runsRoot);
  try {
    const first = countingFetch();
    await mirrorRuns({ base: baseOf(server), token: TOKEN, fetchImpl: first.impl });
    equal(first.fetched.length, 5, first.fetched.join("\n"));
    ok(Math.abs(statSync(join(requesterDir, "run.log")).mtimeMs - statSync(join(dir, "run.log")).mtimeMs) < 1, "the mirror did not keep the service mtime");

    const later = new Date(Date.now() + 5_000);
    writeFileSync(join(dir, "results", "one.json"), JSON.stringify({ id: "one", output: "revised" }));
    utimesSync(join(dir, "results", "one.json"), later, later);
    rmSync(join(dir, "results", "gone.json"));
    const second = countingFetch();
    await mirrorRuns({ base: baseOf(server), token: TOKEN, fetchImpl: second.impl });
    equal(second.fetched.length, 1, second.fetched.join("\n"));
    match(second.fetched[0], /\/results\/one\.json$/);
    match(readFileSync(join(requesterDir, "results", "one.json"), "utf8"), /revised/);
    equal(existsSync(join(requesterDir, "results", "gone.json")), false);
  } finally {
    await close(server);
  }
});

// A service whose listing and file bodies are handed in, so no network is touched. The service
// records a run (wsl.json) as soon as the engine prints resultsDir:, before run.log exists.
function fakeRunService(requesterDir, { files, bodies }) {
  return async (url) => {
    if (url.endsWith("/runs")) {
      return { ok: true, json: async () => ({ runs: [{ id: "key/sweep-1", dir: requesterDir, files }] }) };
    }
    const rel = decodeURIComponent(url.slice(url.indexOf("/runs/") + "/runs/".length)).split("/").slice(2).join("/");
    if (!(rel in bodies)) return { ok: false, status: 404, json: async () => ({ error: "no such run file" }) };
    return { ok: true, arrayBuffer: async () => Buffer.from(bodies[rel]) };
  };
}

test("a mirror whose run has not written run.log yet reads as starting, then shows the roster", async () => {
  const { requesterDir } = runDirs();
  const record = JSON.stringify({ host: "wsl:ubuntu", requester: requesterDir, pathMap: [] });
  const ts = new Date().toISOString();
  const runLog = [
    { ts, event: "run-start", pid: 4242, tasks: [{ id: "one", deps: [] }] },
    { ts, id: "one", state: "running" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n";
  const stage = (withLog) => ({
    files: { "wsl.json": [Buffer.byteLength(record), 1_000], ...(withLog ? { "run.log": [Buffer.byteLength(runLog), 2_000] } : {}) },
    bodies: { "wsl.json": record, ...(withLog ? { "run.log": runLog } : {}) },
  });
  const base = "http://127.0.0.1:1/v1";

  await mirrorRuns({ base, token: TOKEN, fetchImpl: fakeRunService(requesterDir, stage(false)) });
  ok(existsSync(join(requesterDir, MIRROR_MARK)), "the first fetch left no mirror mark");
  equal(existsSync(join(requesterDir, "run.log")), false, "the engine has written no run.log yet");
  // The observed bug: status blamed the path instead of reporting a run that is still starting.
  const before = renderStatus(requesterDir, Date.now());
  ok(before.startsWith("starting —"), before);
  ok(!before.includes("not the run's resultsDir"), before);

  // The engine writes run.log: the next refresh fetches it and status renders the roster.
  await mirrorRuns({ base, token: TOKEN, fetchImpl: fakeRunService(requesterDir, stage(true)) });
  const after = renderStatus(requesterDir, Date.now());
  ok(after.includes("run:"), after);
  ok(after.includes("one"), after);
  ok(!after.includes("starting"), after);
});

test("a dir holding a local run is never overwritten by a mirror", async () => {
  const { runsRoot, requesterDir } = runDirs();
  serviceRun(runsRoot, requesterDir);
  mkdirSync(requesterDir);
  writeFileSync(join(requesterDir, "run.log"), "local\n");
  const server = await serve(runsRoot);
  try {
    const { mirrored, skipped } = await mirrorRuns({ base: baseOf(server), token: TOKEN, fetchImpl: fetch });
    deepEqual(mirrored, []);
    equal(skipped.length, 1);
    match(skipped[0].reason, /not a WSL mirror/);
    equal(readFileSync(join(requesterDir, "run.log"), "utf8"), "local\n");
    equal(existsSync(join(requesterDir, MIRROR_MARK)), false);
  } finally {
    await close(server);
  }
});

test("run endpoints need the token and never serve outside a run dir", async () => {
  const { runsRoot, requesterDir } = runDirs();
  const dir = serviceRun(runsRoot, requesterDir);
  writeFileSync(join(runsRoot, "secret.txt"), "secret");
  const [key, name] = dir.slice(runsRoot.length + 1).split(/[\\/]/);
  const server = await serve(runsRoot);
  try {
    equal(await raw(server, "/v1/runs", { auth: null }), 401);
    equal(await raw(server, `/v1/runs/${key}/${name}/run.log`, { auth: "Bearer wrong" }), 401);
    equal(await raw(server, `/v1/runs/${key}/${name}/run.log`), 200);
    equal(await raw(server, `/v1/runs/${key}/${name}/../../secret.txt`), 404);
    equal(await raw(server, `/v1/runs/${key}/${name}/%2e%2e/%2e%2e/secret.txt`), 404);
    equal(await raw(server, `/v1/runs/${key}/${name}/..%2f..%2fsecret.txt`), 404);
    equal(await raw(server, `/v1/runs/${key}/${name}/results`), 404);
    equal(await raw(server, `/v1/runs/${key}/${name}/%E0%A4%A`), 400);
  } finally {
    await close(server);
  }
});

test("a stop of a mirrored run reaches the engine's own run dir", async () => {
  const { runsRoot, requesterDir } = runDirs();
  const dir = serviceRun(runsRoot, requesterDir);
  const server = await serve(runsRoot);
  try {
    await mirrorRuns({ base: baseOf(server), token: TOKEN, fetchImpl: fetch });
    await stopMirroredRun(requesterDir, { base: baseOf(server), token: TOKEN, fetchImpl: fetch });
    ok(existsSync(stopPath(dir)), "the service's run dir has no stop file");
    equal(existsSync(stopPath(requesterDir)), false, "the stop was written to the mirror, which no engine reads");
  } finally {
    await close(server);
  }
});
