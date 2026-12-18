// Test bridge for calling the native Rust `swarm serve` implementation from Node tests.
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rustBinary, PLUGIN_ROOT } from "./rust-bin.mjs";
import { serializeCostDeps } from "../../scripts/serve-model.mjs";

export const PAGE = fileURLToPath(new URL("../../src/serve/page.html", import.meta.url));

export function serveEval(op, payload = {}) {
  const res = spawnSync(rustBinary(), ["serve-eval", op], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, SWARM_RUST_TEST: "1" },
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`serve-eval ${op} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

export const pageHtml = (template, assetsMap) => {
  if (template === undefined && assetsMap === undefined) return serveEval("pageHtml");
  const payload = {};
  if (template !== undefined) payload.template = template;
  if (assetsMap !== undefined) {
    payload.assets = Object.fromEntries(
      Object.entries(assetsMap).map(([k, v]) => [k, typeof v === "string" ? v : String(v)]),
    );
  }
  return serveEval("pageHtml", payload);
};
export const logosScript = () => serveEval("logosScript");
export const { ICON_SIZES, MASKABLE_SIZES } = serveEval("iconSizes");
export const manifestFor = (token) => serveEval("manifestFor", { token: token ?? null });
export const stampBrandUrls = (html, token) => serveEval("stampBrandUrls", { html, token: token ?? null });
export const safeSegment = (s) => serveEval("safeSegment", { s });

export function projectGrouping(keys) {
  const { groups, labels } = serveEval("projectGrouping", { keys });
  return {
    groupOf: (key) => {
      if (Object.prototype.hasOwnProperty.call(groups, key)) return groups[key];
      return serveEval("projectGrouping", { keys, query: [key] }).groups[key];
    },
    labelOf: (group) => {
      if (Object.prototype.hasOwnProperty.call(labels, group)) return labels[group];
      return serveEval("projectGrouping", { keys, labelQuery: [group] }).labels[group];
    },
  };
}

export const rankCells = (cells, { cloudSuffix = ":cloud", view = null } = {}) =>
  serveEval("rankCells", { cells, cloudSuffix, view });

export const coverage = (report) => serveEval("coverage", { report });
export const reliability = (liveRows) => serveEval("reliability", { liveRows });
export const leaders = (report, k = 3, { overallCells, cloudSuffix = ":cloud" } = {}) =>
  serveEval("leaders", { report, k, overallCells: overallCells ?? null, cloudSuffix });

export const filterRuns = (rows, { finishedPerProject = 10, expanded = new Set() } = {}) =>
  serveEval("filterRuns", { rows, finishedPerProject, expanded: [...expanded] });

export function buildSnapshot(home, cache, { now = Date.now(), heartbeatMs = 15_000, quietWarnMs = 60_000, cloudSuffix = ":cloud", _listRuns, _readRun } = {}) {
  const cached = cache instanceof Map ? Object.fromEntries(cache.entries()) : {};
  const injectedList = typeof _listRuns === "function" ? _listRuns(home, { now, heartbeatMs }) : null;
  let injectedRuns = null;
  if (injectedList && typeof _readRun === "function") {
    injectedRuns = {};
    for (const r of injectedList) injectedRuns[r.dir] = _readRun(r.dir, { now, quietWarnMs, heartbeatMs }) ?? null;
  }
  const res = serveEval("buildSnapshot", {
    home,
    now,
    heartbeatMs,
    quietWarnMs,
    costDeps: serializeCostDeps(home, cloudSuffix),
    cached,
    ...(injectedList ? { injectedList } : {}),
    ...(injectedRuns ? { injectedRuns } : {}),
  });
  if (cache instanceof Map) {
    cache.clear();
    for (const [k, v] of Object.entries(res.cached || {})) cache.set(k, v);
  }
  if (!injectedList && typeof _readRun === "function") {
    for (const dir of res.readDirs || []) _readRun(dir, { now, quietWarnMs, heartbeatMs });
  }
  return { rows: res.rows, version: res.version };
}

export function ensureTls({ home, names, now = Date.now, _renameSync, _permits } = {}) {
  const at = typeof now === "function" ? now() : now;
  const failRename = typeof _renameSync === "function";
  const allowAllPermits = typeof _permits === "function";
  return serveEval("ensureTls", { home, names, now: at, failRename, allowAllPermits });
}

export function leafCovers(cert, names, permits) {
  const pem = typeof cert === "string" ? cert : cert?.toString?.() ?? "";
  return serveEval("leafCovers", { cert: pem, names, allowAllPermits: typeof permits === "function" });
}

export function certStatus({ home, names, now = Date.now } = {}) {
  const at = typeof now === "function" ? now() : now;
  return serveEval("certStatus", { home, names, now: at });
}

export const pidPath = (home) => serveEval("daemon", { fn: "pidPath", home });
export const readPid = (home) => serveEval("daemon", { fn: "readPid", home });
export const writePid = (home, record) => serveEval("daemon", { fn: "writePid", home, record });
export const clearPid = (home) => serveEval("daemon", { fn: "clearPid", home });
export const isAlive = (pid) => serveEval("daemon", { fn: "isAlive", pid });
export const isStale = (record, installedVersion) =>
  serveEval("daemon", { fn: "isStale", record: record ?? null, installedVersion: installedVersion ?? null });
export const blocksStart = (record, installedVersion, ownPid, alive) =>
  serveEval("daemon", { fn: "blocksStart", record: record ?? null, installedVersion: installedVersion ?? null, ownPid, alive });
export const bindFailureRecordAction = (current, prev, ownPid, prevAlive) =>
  serveEval("daemon", { fn: "bindFailureRecordAction", current: current ?? null, prev: prev ?? null, ownPid, prevAlive });
export const hostTrustHint = (a, b) => serveEval("daemon", { fn: "hostTrustHint", caPath: b ?? a });
export const firewallHint = (port) => serveEval("daemon", { fn: "firewallHint", port });
export const logWrite = (dir, event, fields = {}, { file = "dashboard.log", maxBytes = 1_048_576 } = {}) =>
  serveEval("daemon", { fn: "logWrite", dir, event, fields, file, maxBytes });

export async function waitForExit(pid, { deadlineMs = 10_000, pollMs = 100 } = {}) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (!isAlive(pid)) return { exited: true };
    if (Date.now() >= deadline) return { exited: false, reason: `pid ${pid} still alive after ${deadlineMs}ms` };
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function waitForLine(stream, pattern, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; got:\n${buf}`)), timeoutMs);
    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      const m = buf.match(pattern);
      if (m) {
        clearTimeout(timer);
        stream.off("data", onData);
        resolve(m);
      }
    };
    stream.on("data", onData);
  });
}

/**
 * Spawn the native Rust `swarm serve` binary on an ephemeral port for tests/probes.
 */
export async function startRustServer({ home, cfg, now, bind = "127.0.0.1", port = 0, extraEnv = {} } = {}) {
  const cfgPath = join(home, "config.json");
  if (cfg) {
    const merged = {
      ...cfg,
      dashboard: { bind, port, tray: false, ...(cfg.dashboard || {}) },
    };
    writeFileSync(cfgPath, JSON.stringify(merged), "utf8");
  }
  const nowMs = typeof now === "function" ? now() : now;
  const child = spawn(
    rustBinary(),
    ["--plugin-root", PLUGIN_ROOT, "--state-dir", home, "serve", "--bind", bind, "--port", String(port)],
    {
      env: {
        ...process.env,
        SWARM_HOME: home,
        SWARM_CONFIG: cfgPath,
        ...(nowMs != null ? { SWARM_SERVE_NOW_MS: String(nowMs) } : {}),
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
  const match = await waitForLine(child.stdout, /serving ~\/\.swarm\/runs on port (\d+)/).catch((e) => {
    child.kill();
    throw new Error(`${e.message}\nstderr:\n${stderr}`);
  });
  const boundPort = Number(match[1]);
  return {
    port: boundPort,
    child,
    close: () => new Promise((resolve) => {
      if (child.exitCode != null) return resolve();
      child.once("exit", () => resolve());
      child.kill();
      setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(); }, 2000);
    }),
  };
}

/**
 * Node http.Server-compatible adapter backed by the native Rust `swarm serve` binary.
 */
export function createServer(opts = {}) {
  let running = null;
  let boundPort = 0;
  return {
    listen(port = 0, host = "127.0.0.1", cb) {
      if (typeof host === "function") { cb = host; host = "127.0.0.1"; }
      const extraEnv = {};
      if (opts.cfg) {
        extraEnv.SWARM_SERVE_TEST_CFG = JSON.stringify(opts.cfg);
      }
      if (typeof opts._modelRoster === "function") {
        const r = opts._modelRoster();
        extraEnv.SWARM_SERVE_TEST_ROSTER = JSON.stringify(r?.models || []);
      }
      const start = async () => {
        if (typeof opts._readProviderUsage === "function") {
          const u = await opts._readProviderUsage(opts.cfg, { live: true });
          extraEnv.SWARM_SERVE_TEST_USAGE = JSON.stringify(u);
        }
        const mergedCfg = opts.tls
          ? { ...(opts.cfg || {}), dashboard: { ...(opts.cfg?.dashboard || {}), https: true } }
          : opts.cfg;
        running = await startRustServer({
          home: opts.home,
          cfg: mergedCfg,
          now: opts.now,
          bind: host,
          port,
          extraEnv,
        });
        boundPort = running.port;
        cb?.();
      };
      start().catch((e) => { throw e; });
      return this;
    },
    address() {
      return { port: boundPort, address: "127.0.0.1", family: "IPv4" };
    },
    closeAllConnections() {},
    close(cb) {
      if (!running) { cb?.(); return; }
      const r = running;
      running = null;
      r.close().then(() => cb?.(), () => cb?.());
    },
  };
}
