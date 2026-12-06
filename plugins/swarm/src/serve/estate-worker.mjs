// worker_threads entry: rebuilds the estate snapshot off the request/event-loop
// path and posts it back only when the version moves. Single-flight rebuild
// mirrors live.js's browser-side singleFlight — a poll tick or a refresh message
// arriving mid-rebuild sets `dirty` and reruns once, instead of overlapping scans.
import { parentPort, workerData } from "node:worker_threads";
import { refreshRunMirror } from "../wsl/client.mjs";
import { buildSnapshot } from "./estate.mjs";

const { home, pollMs, heartbeatMs, quietWarnMs, cloudSuffix } = workerData;
const cache = new Map();
let lastVersion = null;
let lastMirrorError = null;

function singleFlight(fn) {
  let running = false;
  let dirty = false;
  const run = () => {
    running = true;
    Promise.resolve().then(fn).catch(() => {}).finally(() => {
      running = false;
      if (dirty) { dirty = false; run(); }
    });
  };
  return () => { if (running) { dirty = true; return; } run(); };
}

// WSL runs are read from this machine's copies of them, refreshed before each scan. A service that
// stays down is reported once, not on every poll.
async function refreshMirror() {
  const mirror = await refreshRunMirror().catch((e) => ({ error: e.message }));
  const error = mirror?.error ?? null;
  if (error && error !== lastMirrorError) parentPort.postMessage({ type: "build-error", msg: "WSL run mirror: " + error });
  lastMirrorError = error;
}

const rebuild = singleFlight(async () => {
  await refreshMirror();
  let snapshot;
  // A failing build must be visible: report it rather than let singleFlight's
  // catch swallow it and leave every request on the in-thread fallback, silently.
  try { snapshot = buildSnapshot(home, cache, { now: Date.now(), heartbeatMs, quietWarnMs, cloudSuffix }); }
  catch (e) { parentPort.postMessage({ type: "build-error", msg: String(e?.stack ?? e) }); return; }
  if (snapshot.version === lastVersion) return;
  lastVersion = snapshot.version;
  parentPort.postMessage({ type: "snapshot", version: snapshot.version, rows: snapshot.rows });
});

parentPort.on("message", (msg) => { if (msg?.type === "refresh") rebuild(); });
setInterval(rebuild, pollMs);
rebuild();
