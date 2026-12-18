#!/usr/bin/env node
// Temporary Stage 3a model host for the Rust `swarm serve` server.
// Reads JSON-lines requests `{id, method, params}` on stdin, writes
// `{id, ok, result}` or `{id, ok: false, error}` on stdout, and pushes
// `{event: "snapshot", version, rows}` whenever the estate snapshot changes.
// Deleted method by method in Stage 3b and Stage 4.
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import { swarmHome, getConfig } from "../src/config.mjs";
import { cloudSuffixOf } from "../src/cost-settings.mjs";
import { createPayloads } from "../src/serve/payloads.mjs";
import { createWorkerEstate } from "../src/serve/estate.mjs";
import { createLogger } from "../src/serve/log.mjs";
import { ensureTls, certStatus } from "../src/serve/tls-ca.mjs";
import { hostTrustCheck, lanNames } from "../src/serve/daemon.mjs";

const emit = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const home = process.env.SWARM_HOME || swarmHome();
const cfg = getConfig();
const dash = cfg.dashboard || {};
const cloudSuffix = cloudSuffixOf(cfg);
const quietWarnMs = (cfg.quietWarnSecs ?? 60) * 1000;
const heartbeatMs = Math.max(50, (cfg.heartbeatSecs ?? 15) * 1000);
const pollMs = dash.livenessPollMs ?? 10_000;
const dlog = createLogger({ logDir: home }).log;

const fixedNow = process.env.SWARM_SERVE_NOW_MS ? Number(process.env.SWARM_SERVE_NOW_MS) : null;
const now = () => (fixedNow != null && Number.isFinite(fixedNow) ? fixedNow : Date.now());

const inTest = Boolean(process.env.NODE_TEST_CONTEXT);
const payloads = createPayloads({
  home,
  cfg,
  now,
  log: (msg) => process.stderr.write(`${msg}\n`),
  ...(inTest ? { _refreshPrices: async () => {}, _refreshRoster: async () => {} } : {}),
  _readProviderUsage: async (...args) => {
    const { readProviderUsage } = await import("./swarm.mjs");
    return readProviderUsage(...args);
  },
});

const estate = createWorkerEstate({
  home,
  pollMs,
  heartbeatMs,
  quietWarnMs,
  cloudSuffix,
  dlog,
  _Worker: Worker,
  _setTimeout: setTimeout,
  _firstWaitMs: 5000,
});

estate.onSnapshot((s) => {
  emit({ event: "snapshot", version: s.version, rows: s.rows });
});

async function dispatch(method, params = {}) {
  switch (method) {
    case "snapshot": {
      const s = await estate.current();
      return { version: s.version, rows: s.rows };
    }
    case "refresh": {
      estate.refresh?.();
      return { ok: true };
    }
    case "resolve_run": {
      const found = payloads.resolveRun(params.project, params.name);
      if (!found) return { kind: "missing" };
      if (typeof found === "string") return { kind: "dir", dir: found };
      return { kind: "conflict", body: payloads.conflictPayload(found.conflict) };
    }
    case "run_payload": {
      const data = payloads.runPayload(params.dir);
      return data == null ? { found: false } : { found: true, body: data };
    }
    case "report_payload": {
      const html = payloads.reportPayload(params.dir, params.name);
      return html == null ? { found: false } : { found: true, html };
    }
    case "digest_payload": {
      const html = payloads.digestPayload(params.dir, params.name);
      return html == null ? { found: false } : { found: true, html };
    }
    case "leaf_payload": {
      const data = payloads.leafPayload(params.dir, params.leafId);
      return data == null ? { found: false } : { found: true, body: data };
    }
    case "perf_payload": {
      return payloads.perfPayload(params);
    }
    case "cost_payload": {
      return payloads.costPayload();
    }
    case "usage_payload": {
      return await payloads.usagePayload();
    }
    case "ensure_tls": {
      const names = Array.isArray(params.names) && params.names.length ? params.names : lanNames();
      return ensureTls({ home, names });
    }
    case "tls_status": {
      const names = Array.isArray(params.names) && params.names.length ? params.names : lanNames();
      return certStatus({ home, names });
    }
    case "host_trust": {
      return await hostTrustCheck(home);
    }
    default:
      throw new Error(`unknown model-host method: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (e) {
    process.stderr.write(`bad request json: ${e.message}\n`);
    return;
  }
  const { id, method, params } = req;
  try {
    const result = await dispatch(method, params);
    emit({ id, ok: true, result });
  } catch (e) {
    emit({ id, ok: false, error: e?.message || String(e) });
  }
});

rl.on("close", () => {
  estate.close?.();
  process.exit(0);
});

emit({ event: "ready" });
