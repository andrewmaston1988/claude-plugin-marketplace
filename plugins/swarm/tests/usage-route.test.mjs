// Usage as a top-level screen: `/api/usage` is a LIVE read of every provider, so
// the page fetches it once per navigation — never on a tick, never on the switch.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { createServer } from "./helpers/serve-rust-bridge.mjs";
import { PAGE, loadPage, listData, listRow } from "./helpers/page-harness.mjs";

const estate = { current: () => Promise.resolve({ version: 0, runs: [] }), refresh() {}, onSnapshot() {}, close() {} };

test("/api/usage answers from the injected live reader", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-usage-"));
  const calls = [];
  const cfg = { dashboard: { port: 0, bind: "127.0.0.1", token: null } };
  const server = createServer({ tls: null, home, cfg, _estate: estate, _watch: () => ({ close() {} }), _heartbeatMs: 60_000, _pollMs: 60_000,
    _readProviderUsage: async (c, opts) => { calls.push(opts); return { usages: [{ provider: "ollama", limits: [] }], errors: {} }; } });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const body = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: server.address().port, path: "/api/usage" }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { b += c; });
      res.on("end", () => resolve(JSON.parse(b)));
    }).on("error", reject));
    assert.equal(body.usages[0].provider, "ollama");
    assert.deepEqual(calls, [{ live: true }]);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(home, { recursive: true, force: true });
  }
});

test("the dashboard model host wires the real reader into /api/usage", () => {
  const model = readFileSync(new URL("../scripts/serve-model.mjs", import.meta.url), "utf8");
  const routes = readFileSync(new URL("../rust/src/serve/routes.rs", import.meta.url), "utf8");
  assert.match(routes, /"\/api\/usage"[\s\S]*?"usage_payload"/, "Rust routes /api/usage to the model host");
  assert.match(model, /readProviderUsage\(cfg,\s*\{\s*live:\s*true\s*\}\)/, "and the model host invokes the live reader");
});

// ── the page ─────────────────────────────────────────────────────────────
const isUsage = (u) => u.startsWith("/api/usage");

async function openUsage(calls = []) {
  const P = loadPage({ perfViews: { usageScreen: (data, h, w) => { calls.push(w); return `<div class="stub">usage:${data.tag}:${w}</div>`; } } });
  await P.flush();
  P.respondList(listData(listRow()));
  await P.flush();
  P.location.hash = "#/usage";
  P.fireHashchange();
  await P.flush();
  P.respond(isUsage, { tag: "live", usages: [], errors: {} });
  await P.flush();
  return P;
}

const usageFetches = (P) => P.fetchLog.filter(isUsage).length;

test("#/usage fetches /api/usage once and draws the screen, Week first", async () => {
  const P = await openUsage();
  assert.equal(usageFetches(P), 1);
  assert.ok(P.screenText().includes("usage:live:week"));
  assert.ok(P.screenText().includes("allowance remaining"));
});

test("the Session/Week switch redraws from the payload already held — no second live read", async () => {
  const calls = [];
  const P = await openUsage(calls);
  P.location.hash = "#/usage/session";
  P.fireHashchange();
  await P.flush();
  assert.equal(calls.at(-1), "session");
  P.location.hash = "#/usage/week";
  P.fireHashchange();
  await P.flush();
  assert.equal(calls.at(-1), "week");
  assert.equal(usageFetches(P), 1);
});

test("ticks and SSE events never re-read usage; a fresh navigation does", async () => {
  const P = await openUsage();
  const drainLists = async () => { while (P.pendingCount()) { P.respondList(listData(listRow())); await P.flush(); } };
  P.fireTimers(1000);
  P.fireTimers(5000);
  P.fireSse("runs");
  await P.flush();
  assert.equal(usageFetches(P), 1, "a clock is not a navigation");
  await drainLists(); // the 5s tick's finished-runs poll
  P.location.hash = "#/";
  P.fireHashchange();
  await P.flush();
  await drainLists();
  P.location.hash = "#/usage";
  P.fireHashchange();
  await P.flush();
  assert.equal(usageFetches(P), 2);
});

test("Usage is reached from the bottom nav", () => {
  assert.match(readFileSync(PAGE, "utf8"), /<nav id="nav"[^]*?href="#\/usage"/);
});
