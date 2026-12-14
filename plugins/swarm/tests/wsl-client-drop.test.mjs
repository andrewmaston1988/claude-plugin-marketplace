import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match } from "node:assert/strict";
import { cfgFor, fakeSpawn, writeToken } from "./helpers/wsl-client-fixture.mjs";
import { forward } from "../src/wsl/client.mjs";

// A fetch seam for a service that drops a run's stream: health answers, the `run` exec yields `lines`
// then throws, and a later exec (the fallback) is a `wait` that reports `waitExit`. No network.
function droppingService({ lines, error = "terminated", waitExit = 5 }) {
  const execs = [];
  const ok = () => ({ ok: true, text: async () => "" });
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/health")) return ok();
    // The forwarded wait's mirror refresh lists the service's runs; there are none in this fixture.
    if (String(url).endsWith("/runs")) return { ...ok(), json: async () => ({ runs: [] }) };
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

// A fetch seam whose only exec delivers a terminal `{exit}` frame, then rejects when the client
// closes the stream. No network.
function exitingService({ exit = 0, returnError = "stream close failed" } = {}) {
  const execs = [];
  const encoder = new TextEncoder();
  const ok = () => ({ ok: true, text: async () => "" });
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/health")) return ok();
    // The forwarded run's mirror refresh lists the service's runs; there are none here.
    if (String(url).endsWith("/runs")) return { ...ok(), json: async () => ({ runs: [] }) };
    execs.push(JSON.parse(init.body));
    let served = false;
    return {
      ...ok(),
      body: {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              if (served) return { value: undefined, done: true };
              served = true;
              return { value: encoder.encode(JSON.stringify({ exit }) + "\n"), done: false };
            },
            async return() { throw new Error(returnError); },
          };
        },
      },
    };
  };
  return { execs, fetchImpl };
}

function forwardRun(home, fetchImpl, err) {
  return forward("run", ["sweep.json"], {
    cfg: cfgFor(7332),
    env: { ...process.env, SWARM_HOME: home },
    fetchImpl,
    spawnImpl: fakeSpawn().spawnImpl,
    out: () => {},
    err,
    resolveManifestRef: () => null,
    parseArgsFlag: () => undefined,
  });
}

test("a run stream that drops after its resultsDir line follows the run with a forwarded wait", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = droppingService({
    lines: [JSON.stringify({ s: "out", line: "resultsDir: /mnt/c/Users/a/.swarm/runs/x" })],
  });
  const stderr = [];
  const code = await forwardRun(home, fetchImpl, (line) => stderr.push(line));
  equal(code, 5);
  deepEqual(execs.map((e) => e.cmd), ["run", "wait"]);
  deepEqual(execs[1].argv, ["/mnt/c/Users/a/.swarm/runs/x"]);
  deepEqual(stderr, ["swarm: lost the WSL service stream — the client is following the run's state with swarm wait C:\\Users\\a\\.swarm\\runs\\x"]);
});

test("a preview whose stream drops keeps the old error instead of following it with a wait", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = droppingService({
    lines: [
      JSON.stringify({ s: "out", line: "resultsDir: /mnt/c/Users/a/.swarm/runs/x" }),
      JSON.stringify({ s: "out", line: "confirm: swarm run sweep.json --confirm abc123abc123" }),
    ],
  });
  const stderr = [];
  const code = await forwardRun(home, fetchImpl, (line) => stderr.push(line));
  equal(code, 1);
  deepEqual(execs.map((e) => e.cmd), ["run"]);
  deepEqual(stderr, ["swarm: the WSL service ended the stream without an exit code"]);
});

test("a terminal exit frame keeps its code when closing the stream rejects", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = exitingService({ exit: 0 });
  const stderr = [];
  const code = await forwardRun(home, fetchImpl, (line) => stderr.push(line));
  equal(code, 0);
  deepEqual(execs.map((e) => e.cmd), ["run"]);
  match(stderr.join("\n"), /could not close the WSL service stream — stream close failed/);
});

test("a malformed frame is reported with its own message and is not read as a dropped stream", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = droppingService({ lines: ["not json"] });
  const stderr = [];
  const code = await forwardRun(home, fetchImpl, (line) => stderr.push(line));
  equal(code, 1);
  deepEqual(execs.map((e) => e.cmd), ["run"]);
  match(stderr.join("\n"), /^swarm: .*(is not valid JSON|Unexpected token)/m);
});

test("a run stream that drops before any resultsDir line keeps the old error and exits 1", async () => {
  const home = writeToken();
  const { execs, fetchImpl } = droppingService({
    lines: [JSON.stringify({ s: "out", line: "hello" })],
  });
  const stderr = [];
  const code = await forwardRun(home, fetchImpl, (line) => stderr.push(line));
  equal(code, 1);
  deepEqual(execs.map((e) => e.cmd), ["run"]);
  deepEqual(stderr, ["swarm: the WSL service ended the stream without an exit code"]);
});
