// The HTTP face of the WSL swarm service: a loopback-only server that checks every request
// before any route runs, then hands exec requests to the engine and streams its output back.
import { createReadStream, existsSync, readdirSync } from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { runLiveness } from "../runlog.mjs";
import { expandHome, hostId } from "./paths.mjs";
import { serveGit } from "./git-http.mjs";
import { cloneIdentity, clonePath, ensureClone, ForeignClone } from "./repos.mjs";
import { listServiceRuns, runDirById, runFile, stopServiceRun } from "./run-dirs.mjs";
import { STDERR_TAIL } from "./worker-handoff.mjs";

export const PROTOCOL = "v1";

// Apply to results, digest text, status and worktree records when sending a run's data.
export function outboundRunPayload(payload, paths) {
  return paths ? paths.outbound(payload) : payload;
}

const readdirSafe = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * How many run dirs under `runsRoot` are still alive: a `run.log` and no terminal record, by the same
 * liveness rule every reader uses (`runLiveness`). These are the runs a restarted service did not serve —
 * their execs are orphaned — so `/health` must count them too, or the keepalive releases and the distro
 * idle-stops them. A run's exec and its run dir are the same work, so callers take the max, never the sum.
 * A missing root counts 0.
 */
export function activeRunCount(runsRoot, { heartbeatMs }) {
  if (!runsRoot) return 0;
  let count = 0;
  for (const key of readdirSafe(runsRoot)) {
    for (const name of readdirSafe(join(runsRoot, key))) {
      const dir = join(runsRoot, key, name);
      // runLiveness reports a dir with no run.log as alive; require the log it uses as evidence.
      if (!existsSync(join(dir, "run.log"))) continue;
      const { finishedMs, stoppedMs, abortedMs } = runLiveness(dir, { heartbeatMs });
      if (finishedMs === null && stoppedMs === null && abortedMs === null) count += 1;
    }
  }
  return count;
}

const WORKER_ARGS = [
  "--input-type=module",
  "-e",
  `import(${JSON.stringify(new URL("./exec.mjs", import.meta.url).href)}).then((m) => m.workerMain())`,
];
const MAX_BODY_BYTES = 128 * 1024 * 1024;

/**
 * Serves each exec request in a child process, so the git and copy work of preparing a request never
 * stalls this process's event loop (and so `/health`). The request goes in on stdin as JSON (`raw`, the
 * body as received, when the caller has it); the child
 * answers with `{ s, line }` output, `{ git }` branch locations and a final `{ exit }`. `args` is the
 * child's command line and `spawnImpl` the spawn, both seams for tests. An aborted `signal` (the client left
 * before the reply ended) sends the child SIGTERM once.
 */
export function execInChild({ args = WORKER_ARGS, spawnImpl = spawn } = {}) {
  return (req, { emit, signal, raw = JSON.stringify(req) }) => new Promise((resolve) => {
    const child = spawnImpl(process.execPath, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let exit = null;
    let stderr = "";
    let settled = false;
    signal?.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const lines = createInterface({ input: child.stdout });
    const drained = new Promise((done) => lines.once("close", done));
    lines.on("line", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (Number.isInteger(msg?.exit)) exit = msg.exit;
      else if (msg?.git) emit({ git: msg.git });
      else if (typeof msg?.line === "string") emit({ s: msg.s === "out" ? "out" : "err", line: msg.line });
    });
    child.stderr.setEncoding("utf8").on("data", (c) => { stderr = (stderr + c).slice(-STDERR_TAIL); });
    child.stdin.on("error", () => {});
    child.once("error", (e) => {
      emit({ s: "err", line: `swarm: could not start the exec worker: ${e.message}` });
      finish(1);
    });
    child.once("close", async (code) => {
      await drained;
      if (exit !== null) return finish(exit);
      emit({ s: "err", line: `swarm: the exec worker exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}` });
      finish(1);
    });
    child.stdin.end(raw);
  });
}

const defaultExec = execInChild();

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body) + "\n");
}

// The one refusal shape: the service sends `{ error }`, and refusalOf reads it back on the requester's side.
function refuse(res, status, error) {
  sendJson(res, status, { error });
}

/** The reason a service reply was refused: its `error`, else its HTTP status. */
export async function refusalOf(res) {
  const body = await res.json().catch(() => null);
  return body?.error ?? `HTTP ${res.status}`;
}

// timingSafeEqual throws on unequal lengths, so the length is compared first.
function bearerMatches(header, token) {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length));
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

// Decoded once: a multi-byte character can straddle two socket chunks. Resolves to null, without reading
// the rest, once the body passes the limit.
export async function readBody(req, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `readToken` returns the current bearer token and is called once here and again on every request, so a
 * rotated token file takes effect without a restart. At startup a throw or a blank result stops the service starting;
 * on a request it refuses that request with 401.
 */
export function startService({ port, readToken, version, cloneRoot, runsRoot, execImpl = defaultExec, heartbeatMs = 15_000 }) {
  const first = readToken();
  if (typeof first !== "string" || first.trim() === "") {
    throw new Error("swarm: the service token is empty — run swarm service install");
  }
  let live = 0;

  function currentToken() {
    try {
      const token = readToken();
      return typeof token === "string" && token.trim() !== "" ? token : null;
    } catch {
      return null;
    }
  }

  async function exec(req, res) {
    const raw = await readBody(req);
    if (raw === null) return refuse(res, 413, `exec body is over ${MAX_BODY_BYTES} bytes`);
    let execReq;
    try {
      execReq = JSON.parse(raw);
    } catch {
      return refuse(res, 400, "exec body is not JSON");
    }
    const emit = (message) => res.write(JSON.stringify(message) + "\n");
    let code;
    const controller = new AbortController();
    live += 1;
    try {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.once("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      code = await execImpl(execReq, { emit, signal: controller.signal, raw });
    } catch (err) {
      emit({ s: "err", line: err.message });
      code = 1;
    } finally {
      live -= 1;
    }
    res.end(JSON.stringify({ exit: code }) + "\n");
  }

  async function git(req, res, encoded, endpoint) {
    if (!cloneRoot) return refuse(res, 404, "Git remote is unavailable");
    const root = expandHome(cloneRoot);
    let name;
    let physical;
    try {
      name = decodeURIComponent(encoded);
      physical = clonePath(root, name);
    } catch (error) {
      if (error instanceof URIError || error instanceof ForeignClone) return refuse(res, 400, "invalid Git clone name");
      throw error;
    }
    const query = req.url.split("?")[1] ?? "";
    if (req.method === "PUT" && !endpoint && !query) {
      const raw = await readBody(req, 8192);
      if (raw === null) return refuse(res, 413, "Git clone registration is too large");
      let registration;
      try {
        registration = JSON.parse(raw);
      } catch {
        return refuse(res, 400, "Git clone registration is not JSON");
      }
      try {
        ensureClone({ name, logical: registration?.logical }, { cloneRoot: root, create: true });
      } catch (error) {
        if (error instanceof ForeignClone) return refuse(res, 409, error.message);
        throw error;
      }
      res.writeHead(204).end();
      return;
    }
    const advertisement = req.method === "GET" && endpoint === "info/refs" && /^service=git-(upload|receive)-pack$/.test(query);
    const pack = req.method === "POST" && /^git-(upload|receive)-pack$/.test(endpoint) &&
      req.headers["content-type"] === "application/x-" + endpoint + "-request" && !query;
    if ((!advertisement && !pack) || cloneIdentity(physical) === null) return refuse(res, 404, "no Git endpoint for this clone");
    return serveGit(req, res, physical, endpoint, query);
  }

  // GET /runs lists them; GET /runs/<key>/<name>/<file> reads one file; POST /runs/<key>/<name>/stop stops one.
  function runs(req, res, route) {
    if (!runsRoot) return refuse(res, 404, "run dirs are unavailable");
    let segments;
    try {
      segments = route.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      return refuse(res, 400, "invalid run path");
    }
    if (req.method === "GET" && !segments.length) return sendJson(res, 200, { runs: listServiceRuns(runsRoot) });
    const dir = segments.length >= 3 ? runDirById(runsRoot, segments[0], segments[1]) : null;
    if (!dir) return refuse(res, 404, "no such run");
    if (req.method === "POST" && segments.length === 3 && segments[2] === "stop") {
      return stopServiceRun(dir) ? res.writeHead(204).end() : refuse(res, 409, "the run has not started");
    }
    const file = req.method === "GET" ? runFile(dir, segments.slice(2)) : null;
    if (!file) return refuse(res, 404, "no such run file");
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  }

  function handle(req, res) {
    const path = req.url.split("?")[0];
    const [, proto = "", route = ""] = /^\/([^/]*)(\/.*)?$/.exec(path) ?? [];
    if (proto !== PROTOCOL) {
      return refuse(res, 426, `protocol "${proto}" is not served here (this service speaks ${PROTOCOL}); run swarm service restart`);
    }
    if (req.headers.origin !== undefined) return refuse(res, 403, "requests carrying an Origin header are refused");
    const { port: bound } = server.address();
    if (req.headers.host !== `localhost:${bound}` && req.headers.host !== `127.0.0.1:${bound}`) {
      return refuse(res, 403, `Host must be localhost:${bound} or 127.0.0.1:${bound}`);
    }
    const token = currentToken();
    if (token === null) return refuse(res, 401, "the service token is missing or empty — run swarm service install");
    if (!bearerMatches(req.headers.authorization, token)) {
      return refuse(res, 401, "bearer token missing or wrong");
    }
    if (req.method === "GET" && route === "/health") {
      return sendJson(res, 200, { protocol: PROTOCOL, version, host: hostId(), live: Math.max(live, activeRunCount(runsRoot, { heartbeatMs })) });
    }
    if (req.method === "POST" && route === "/exec") return exec(req, res);
    if (route === "/runs" || route.startsWith("/runs/")) return runs(req, res, route.slice("/runs".length));
    const remote = /^\/git\/([^/]+)(?:\/(.*))?$/.exec(route);
    if (remote) return git(req, res, remote[1], remote[2] ?? "");
    return refuse(res, 404, "no route " + req.method + " " + path);
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(handle(req, res)).catch((err) => {
      if (!res.headersSent) refuse(res, 500, err.message);
      else res.end();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
