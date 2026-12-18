// Pre-deletion golden corpus replay: verifies that the native Rust `swarm serve`
// server reproduces the exact HTTP responses captured from the JS server oracle
// before `src/serve/*.mjs` was deleted.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { touchHeartbeat, heartbeatPath } from "../src/results.mjs";
import { startRustServer } from "./helpers/serve-rust-bridge.mjs";

const GOLDEN_PATH = new URL("./fixtures/serve-golden/routes.json", import.meta.url);
const NOW = 1_750_000_000_000;

function rawGet(port, path, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        contentType: res.headers["content-type"] || "",
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
    req.end();
  });
}

function buildGoldenHome(root) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "config.json"), JSON.stringify({
    dashboard: { bind: "127.0.0.1", port: 0, token: "golden-tok", tray: false, https: false },
    grading: { enabled: true },
    display: { money: false },
  }));
  const rd = join(root, "output", "C--code-demo", "sweep-1");
  mkdirSync(join(rd, "results"), { recursive: true });
  const t = NOW / 1000;
  writeFileSync(join(rd, "manifest.json"), JSON.stringify({
    goal: "golden demo sweep",
    tasks: [
      { id: "a", provider: "ollama", model: "glm-5.2:cloud", prompt: "check a" },
      { id: "b", provider: "ollama", model: "minimax-m3:cloud", prompt: "check b" },
    ],
  }));
  writeFileSync(join(rd, "run.log"), [
    JSON.stringify({
      ts: new Date(NOW - 60_000).toISOString(), event: "run-start", pid: 1,
      tasks: [
        { id: "a", provider: "ollama", model: "glm-5.2:cloud" },
        { id: "b", provider: "ollama", model: "minimax-m3:cloud" },
      ],
    }),
    JSON.stringify({
      ts: new Date(NOW - 30_000).toISOString(), id: "a", state: "ok", durationMs: 1200,
      tokens: { input: 900, output: 100, cacheCreation: 0, cacheRead: 0 },
    }),
    JSON.stringify({
      ts: new Date(NOW).toISOString(), id: "b", state: "running",
      tokens: { input: 500, output: 100, cacheCreation: 0, cacheRead: 0 },
    }),
  ].join("\n") + "\n");
  utimesSync(join(rd, "run.log"), t, t);
  touchHeartbeat(rd, new Date(NOW).toISOString(), 1);
  utimesSync(heartbeatPath(rd), t, t);
  writeFileSync(join(rd, "results", "a.json"), JSON.stringify({
    id: "a", provider: "ollama", runner: "ollama", model: "glm-5.2:cloud",
    ok: true, exit: 0, durationMs: 1200, prompt: "check a", output: "looks good",
  }));
  writeFileSync(join(rd, "report.md"), "# Report\n\nAll clear.\n");
  writeFileSync(join(rd, "digest.md"), "# Digest\n\nSummary.\n");
}

function normalize(val, home) {
  if (typeof val === "string") return val.split(home).join("<HOME>").replaceAll("\\", "/");
  if (Array.isArray(val)) return val.map((v) => normalize(v, home));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) out[k] = normalize(v, home);
    return out;
  }
  return val;
}

const ROUTES = [
  { path: "/", kind: "json" },
  { path: "/manifest.webmanifest?t=golden-tok", kind: "json" },
  { path: "/api/runs?t=golden-tok", kind: "json" },
  { path: "/api/runs/C--code-demo/sweep-1?t=golden-tok", kind: "json" },
  { path: "/api/runs/C--code-demo/sweep-1/report?t=golden-tok", kind: "text" },
  { path: "/api/runs/C--code-demo/sweep-1/digest?t=golden-tok", kind: "text" },
  { path: "/api/runs/C--code-demo/sweep-1/leaves/a?t=golden-tok", kind: "json" },
  { path: "/api/runs/C--code-demo/sweep-1/leaves/b?t=golden-tok", kind: "json" },
  { path: "/api/perf?t=golden-tok", kind: "json" },
  { path: "/api/perf?t=golden-tok&aspect=bogus", kind: "json" },
  { path: "/api/cost?t=golden-tok", kind: "json" },
  { path: "/api/runs/..%2Fetc/passwd?t=golden-tok", kind: "json" },
  { path: "/api/runs?t=golden-tok", method: "POST", kind: "json" },
];

test("native Rust serve matches the pre-deletion golden corpus", async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-serve-golden-")));
  const home = join(base, "home");
  buildGoldenHome(home);

  if (process.env.CAPTURE_GOLDEN === "1") {
    const jsServerUrl = new URL("../src/serve/server.mjs", import.meta.url);
    if (!existsSync(jsServerUrl)) {
      throw new Error("CAPTURE_GOLDEN=1 requires the pre-deletion JS server (src/serve/server.mjs is deleted)");
    }
    const { createServer } = await import(jsServerUrl.href);
    const { buildSnapshot } = await import(new URL("../src/serve/estate.mjs", import.meta.url).href);
    const { getConfig } = await import("../src/config.mjs");
    const prevHome = process.env.SWARM_HOME;
    const prevCfg = process.env.SWARM_CONFIG;
    process.env.SWARM_HOME = home;
    process.env.SWARM_CONFIG = join(home, "config.json");
    const cfg = getConfig();
    const snap = buildSnapshot(home, new Map(), { now: NOW });
    const srv = createServer({
      home, cfg, now: () => NOW,
      _estate: { current: async () => snap, refresh() {}, onSnapshot() {}, close() {} },
      _refreshPrices: async () => {}, _refreshRoster: async () => {},
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const captured = {};
    try {
      for (const r of ROUTES) {
        const key = `${r.method || "GET"} ${r.path}`;
        const res = await rawGet(port, r.path, r.method || "GET");
        captured[key] = {
          status: res.status,
          contentType: res.contentType,
          body: r.kind === "json" ? normalize(JSON.parse(res.body.toString("utf8")), home) : res.body.toString("utf8"),
        };
      }
    } finally {
      srv.closeAllConnections();
      await new Promise((r) => srv.close(r));
      if (prevHome === undefined) delete process.env.SWARM_HOME; else process.env.SWARM_HOME = prevHome;
      if (prevCfg === undefined) delete process.env.SWARM_CONFIG; else process.env.SWARM_CONFIG = prevCfg;
    }
    mkdirSync(new URL("./fixtures/serve-golden/", import.meta.url), { recursive: true });
    writeFileSync(GOLDEN_PATH, JSON.stringify(captured, null, 2) + "\n", "utf8");
    rmSync(base, { recursive: true, force: true });
    return;
  }

  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8"));
  const srv = await startRustServer({ home, now: NOW });
  try {
    for (const r of ROUTES) {
      const key = `${r.method || "GET"} ${r.path}`;
      const expected = golden[key];
      const res = await rawGet(srv.port, r.path, r.method || "GET");
      assert.equal(res.status, expected.status, `status mismatch on ${key}`);
      assert.equal(res.contentType, expected.contentType, `content-type mismatch on ${key}`);
      const actualBody = r.kind === "json"
        ? normalize(JSON.parse(res.body.toString("utf8")), home)
        : res.body.toString("utf8");
      assert.deepEqual(actualBody, expected.body, `body mismatch on ${key}`);
    }
  } finally {
    await srv.close();
    rmSync(base, { recursive: true, force: true });
  }
});
