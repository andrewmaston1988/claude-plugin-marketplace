// The WSL client decides local versus forwarded execution from a run-dir lookup that now unions both
// results roots. A name that exists and holds history under both is a conflict, not a coin toss: the
// client must refuse before the affinity decision or the forward, naming both directories and the way out.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeRequest } from "../src/wsl/client.mjs";

const TOKEN = "client-conflict-token";
const root = () => mkdtempSync(join(tmpdir(), "swarm-client-conflict-"));

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function repoWithManifest(dir, manifest = { tasks: [] }) {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "init"]);
  const path = join(dir, "sweep.json");
  writeFileSync(path, JSON.stringify(manifest));
  return path;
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

function writeToken(home) {
  writeFileSync(join(home, "wsl-token"), `${TOKEN}\n`);
  return home;
}

test("a name holding history under both roots is refused before affinity or forward, naming both dirs and the way out", async () => {
  const home = writeToken(root());
  const manifest = repoWithManifest(join(root(), "repo"));
  const runsDir = join(home, "runs", "repo", "sweep-1");
  const outputDir = join(home, "output", "repo", "sweep-1");
  const stderr = [];
  let resolverCalls = 0;
  let sent = 0;
  const { spawnImpl, calls } = fakeSpawn();

  const code = await withPlatform("win32", () => routeRequest("run", [manifest], {
    cfg: { wsl: { distro: "my-distro", port: 7332 } },
    env: { SWARM_HOME: home },
    spawnImpl,
    fetchImpl: async () => {
      sent += 1;
      throw new Error("a conflicting run must not be sent anywhere");
    },
    out: () => {},
    err: (line) => stderr.push(line),
    parseArgsFlag: () => undefined,
    defaultResultsDir: () => {
      resolverCalls += 1;
      return { conflict: [runsDir, outputDir] };
    },
  }));

  equal(code, 1);
  equal(resolverCalls, 1);
  equal(sent, 0);
  equal(calls.length, 0);
  const message = stderr.join("\n");
  ok(message.includes(runsDir), message);
  ok(message.includes(outputDir), message);
  match(message, /both results roots/);
  match(message, /inspect each/);
  match(message, /preserve both/);
  match(message, /reconcile/);
  ok(!/migrate-home/.test(message), "the refusal must not send the operator to the mover, which refuses this state");
});

test("the lookup receives the supplied home, the configured lease and the injected skeleton classifier", async () => {
  const home = writeToken(root());
  const manifest = repoWithManifest(join(root(), "repo"));
  // Empty, so the affinity decision is "no run" and the route ends without a forward.
  const runDir = join(home, "output", "repo", "sweep-1");
  mkdirSync(runDir, { recursive: true });
  let seen;
  const skeleton = () => false;
  const { spawnImpl } = fakeSpawn();
  const code = await withPlatform("linux", () => routeRequest("run", [manifest], {
    cfg: { wsl: { distro: "my-distro", port: 7332 }, heartbeatSecs: 60 },
    env: { SWARM_HOME: home },
    spawnImpl,
    out: () => {},
    err: () => {},
    parseArgsFlag: () => undefined,
    isSkeleton: skeleton,
    defaultResultsDir: (...args) => {
      seen = args[3];
      return runDir;
    },
  }));
  equal(code, null);
  equal(seen.home, home);
  equal(seen.heartbeatMs, 60_000);
  equal(seen.isSkeleton, skeleton);
});

test("a resolver result with one empty side routes exactly as the single directory does", async () => {
  const home = writeToken(root());
  const manifest = repoWithManifest(join(root(), "repo"));
  // A started Windows-local run: the single-directory branch must be handed to the affinity
  // decision unchanged, which routes it to local execution and sends nothing.
  const runDir = join(home, "output", "repo", "sweep-1");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "state.json"), "{}\n");
  let sent = 0;
  const { spawnImpl, calls } = fakeSpawn();
  const code = await withPlatform("win32", () => routeRequest("run", [manifest], {
    cfg: { wsl: { distro: "my-distro", port: 7332 } },
    env: { SWARM_HOME: home },
    spawnImpl,
    fetchImpl: async () => {
      sent += 1;
      throw new Error("a local run must not be forwarded");
    },
    out: () => {},
    err: () => {},
    parseArgsFlag: () => undefined,
    defaultResultsDir: () => runDir,
  }));
  equal(code, null);
  equal(sent, 0);
  equal(calls.length, 0);
});

test("an explicit resultsDir bypasses the union resolver", async () => {
  const home = writeToken(root());
  const runDir = join(home, "output", "repo", "explicit-1");
  const manifest = repoWithManifest(join(root(), "repo"), { resultsDir: runDir, tasks: [] });
  let resolverCalls = 0;
  const { spawnImpl, calls } = fakeSpawn();
  const code = await withPlatform("linux", () => routeRequest("run", [manifest], {
    cfg: { wsl: { distro: "my-distro", port: 7332 } },
    env: { SWARM_HOME: home },
    spawnImpl,
    fetchImpl: async () => {
      throw new Error("nothing is sent from a plain linux session");
    },
    out: () => {},
    err: () => {},
    parseArgsFlag: () => undefined,
    defaultResultsDir: () => {
      resolverCalls += 1;
      throw new Error("an explicit resultsDir must never reach the resolver");
    },
  }));
  equal(code, null);
  equal(resolverCalls, 0);
  equal(calls.length, 0);
});
