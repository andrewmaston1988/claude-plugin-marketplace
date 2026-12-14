// The worker-to-worker protocol is the service's existing stdin JSON and stdout NDJSON.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const STDERR_TAIL = 2000;

export async function handOff({ copy, raw, write, env = process.env, signal }) {
  const entry = pathToFileURL(join(copy, "src", "wsl", "exec.mjs"));
  const child = spawn(process.execPath, [
    "--input-type=module", "-e",
    `const { workerMain } = await import(${JSON.stringify(entry.href)}); await workerMain();`,
  ], { env: { ...env, SWARM_WORKER_HANDOFF: "1" }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
  let stderr = "";
  let spawnError;
  child.on("error", (error) => { spawnError = error.message; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
  child.stdin.on("error", () => {});
  const terminate = () => child.kill("SIGTERM");
  signal?.addEventListener("abort", terminate, { once: true });
  if (signal?.aborted) terminate();
  child.stdin.end(raw);

  try {
    let exit;
    const relay = async (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        // The service ignores malformed lines. Relay them unchanged too.
      }
      if (Number.isInteger(message?.exit)) exit = message.exit;
      await write(line);
    };
    let pending = "";
    for await (const chunk of child.stdout.setEncoding("utf8")) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop();
      for (const line of lines) await relay(line);
    }
    if (pending) await relay(pending);
    const { code, signal: killedBy } = await closed;
    if (exit !== undefined) return exit;

    const detail = stderr.trim() || spawnError;
    const line = `swarm: the handed-off exec worker in ${copy} exited ${killedBy ? `on signal ${killedBy}` : `with code ${code}`}${detail ? ": " + detail : ""}`;
    await write(JSON.stringify({ s: "err", line }));
    await write(JSON.stringify({ exit: 1 }));
    return 1;
  } finally {
    signal?.removeEventListener("abort", terminate);
  }
}

/** Serve one stdin request, keeping the worker alive if its output reader goes away. */
export async function runWorker({ handleExec, spawnEngine, stopRunOnSigterm }, seams = {}) {
  let outputClosed = false;
  let writing;
  process.stdout.on("error", () => {
    outputClosed = true;
    writing?.();
  });
  const write = (line) => new Promise((done) => {
    if (outputClosed) {
      done();
      return;
    }
    writing = done;
    process.stdout.write(line + "\n", (error) => {
      if (error) outputClosed = true;
      writing = undefined;
      done();
    });
  });
  const controller = new AbortController();
  const terminate = () => controller.abort();
  process.on("SIGTERM", terminate);
  let pending = Promise.resolve();
  const emit = (message) => { pending = pending.then(() => write(JSON.stringify(message))); };
  let delegated = false;
  let stopOnLine;
  try {
    let code;
    try {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const req = JSON.parse(raw);
      if (req.cmd === "run") {
        stopOnLine = stopRunOnSigterm(process, (e) => emit({ s: "err", line: `swarm: could not write the stop file: ${e.message}` }));
      }
      const engine = seams.spawnEngine ?? spawnEngine;
      const spawnThenEnd = async (...args) => {
        try {
          return await engine(...args);
        } finally {
          stopOnLine?.end();
        }
      };
      const delegate = async (copy) => {
        const exit = await handOff({ copy, raw, write, signal: controller.signal });
        delegated = true;
        return exit;
      };
      code = await handleExec(req, {
        ...seams, emit, stopped: () => controller.signal.aborted, spawnEngine: spawnThenEnd,
        // An injected engine is local to this worker and must serve the request here.
        delegate: seams.spawnEngine ? undefined : delegate,
        onEngineLine: (s, line) => { if (s === "out") stopOnLine?.(line); },
      });
    } catch (e) {
      emit({ s: "err", line: e.message });
      code = 1;
    }
    await pending;
    if (!delegated) await write(JSON.stringify({ exit: code }));
  } finally {
    stopOnLine?.end();
    process.removeListener("SIGTERM", terminate);
  }
}
