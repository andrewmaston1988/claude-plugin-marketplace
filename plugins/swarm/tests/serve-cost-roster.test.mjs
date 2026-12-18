// A corrupt roster once threw out of the reader and 500ed the request.
// The dashboard's cost view reads that roster, so without a catch the throw escapes
// the request and 500s a page whose only job is display. The row drives the real
// endpoint, not the helper: a unit test on costRoster would pass with the catch
// removed from the request path.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { createServer } from "./helpers/serve-rust-bridge.mjs";
import * as costSettings from "../src/cost-settings.mjs";
import { parseModels } from "../src/antigravity.mjs";
import { costText } from "../src/run-cost.mjs";
import { probeProvider } from "../src/providers.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { refreshStubs } from "./helpers/serve-fixture.mjs";
import { loadPerfViews, H } from "./helpers/perf-views-harness.mjs";

const noopEstate = {
  current: () => Promise.resolve({ version: 1, projects: [] }),
  refresh: () => {},
  onSnapshot: () => {},
  close: () => {},
};

async function getPerf(home, options = {}) {
  const server = createServer({ tls: null,
    home,
    cfg: { quietWarnSecs: 60, grading: { enabled: true }, dashboard: { port: 0, bind: "127.0.0.1", token: null }, ...options.cfg },
    _watch: () => ({ close() {} }),
    _estate: noopEstate,
    // The real roster reader stays: the corrupt cache is this row's subject.
    ...refreshStubs,
    ...options.seams,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    return await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: options.path || "/api/perf" }, (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }).on("error", reject);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("dashboard and seating use the shared cost provider list", async () => {
  assert.equal(typeof costSettings.seatCostProviders, "function", "the provider list must be shared");
  const home = mkdtempSync(join(tmpdir(), "swarm-cost-providers-"));
  try {
    mkdirSync(join(home, "runs"));
    const cfg = { providers: {
      ollama: { enabled: false }, claude: { enabled: false },
      codex: { enabled: true }, cursor: { enabled: true },
    } };
    const models = [{ provider: "codex", model: "gpt-6-luna" }, { provider: "cursor", model: "composer-2.5" }];
    const providers = costSettings.seatCostProviders(["codex", "cursor"]);
    assert.deepEqual(providers, ["codex", "cursor"]);
    const rows = await costSettings.seatCostRows({ cfg, env: { SWARM_HOME: home }, models });
    assert.deepEqual([...new Set(rows.map((row) => row.provider))], providers);
    const { status, body } = await getPerf(home, { cfg, path: "/api/cost", seams: { _modelRoster: () => ({ models }) } });
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(body).sections.map((section) => section.provider), providers);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("serve: a corrupt models-cache renders an empty cost roster instead of 500ing the perf page", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-cost-roster-"));
  mkdirSync(join(home, "runs"), { recursive: true });
  // Not JSON at all — the shape the envelope reader still throws on.
  writeFileSync(join(home, "models-cache.json"), "{ this is not json", "utf8");
  try {
    const { status, body } = await getPerf(home);
    assert.equal(status, 200, `a corrupt roster must not fail the request; got ${status}: ${body.slice(0, 200)}`);
    const parsed = JSON.parse(body);
    assert.ok(parsed.views?.cost, "the cost view must still render");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The twelve ids the catalog keeps. The seam is this request's roster.cursor.
const CURSOR_ROSTER = [
  "composer-2.5",
  "cursor-grok-4.5-high", "cursor-grok-4.5-low", "cursor-grok-4.5-medium",
  "cursor-grok-4.6-high", "cursor-grok-4.6-low", "cursor-grok-4.6-medium", "cursor-grok-4.6-xhigh",
  "grok-4.7-high", "grok-4.7-low", "grok-4.7-medium", "grok-4.7-xhigh",
];

for (const path of ["/api/cost", "/api/perf"]) test(`Cursor ${path} lists the roster and keeps the pool rise of unlisted tokens`, async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-cursor-roster-"));
  mkdirSync(join(home, "runs"));
  const excluded = ["auto", "grok-4.7-high-fast", "grok-4.7"];
  const tokens = Object.fromEntries(["grok-4.7-low", ...excluded].map((id) => [id, 1000000]));
  const snapshots = [
    { provider: "cursor", cycle: "cycle", totalPercentUsed: 10, tokensByModel: {} },
    { provider: "cursor", cycle: "cycle", totalPercentUsed: 12, tokensByModel: tokens, nonSeatable: excluded },
    { provider: "cursor", cycle: "cycle", totalPercentUsed: 14, tokensByModel: { ...tokens, "composer-2.5": 1000000 }, nonSeatable: excluded },
  ];
  writeFileSync(join(home, "usage-history.jsonl"), snapshots.map(JSON.stringify).join("\n") + "\n");
  try {
    const { status, body } = await getPerf(home, {
      path,
      cfg: { providers: { cursor: { enabled: true } } },
      seams: { _modelRoster: () => ({ models: CURSOR_ROSTER.map((model) => ({ provider: "cursor", model })) }) },
    });
    assert.equal(status, 200, body.slice(0, 200));
    const data = JSON.parse(body);
    const cost = path === "/api/perf" ? data.views.cost : data;
    const rows = cost.sections.find((s) => s.provider === "cursor").spread;
    assert.deepEqual(rows.map((r) => ({ model: r.model, mult: r.mult })).sort((a, b) => a.model.localeCompare(b.model)), [
      { model: "composer-2.5", mult: 4 },
      { model: "cursor-grok-4.5-high", mult: null },
      { model: "cursor-grok-4.5-low", mult: null },
      { model: "cursor-grok-4.5-medium", mult: null },
      { model: "cursor-grok-4.6-high", mult: null },
      { model: "cursor-grok-4.6-low", mult: null },
      { model: "cursor-grok-4.6-medium", mult: null },
      { model: "cursor-grok-4.6-xhigh", mult: null },
      { model: "grok-4.7-high", mult: null },
      { model: "grok-4.7-low", mult: 1 },
      { model: "grok-4.7-medium", mult: null },
      { model: "grok-4.7-xhigh", mult: null },
    ]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Cursor meter and unmeasured roster render separately from Ollama", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-cursor-cost-"));
  mkdirSync(join(home, "runs"));
  const snapshots = [
    { provider: "cursor", cycle: "cycle", totalPercentUsed: 10, tokensByModel: { "grok-4.7-low": 100 } },
    { provider: "cursor", cycle: "cycle", totalPercentUsed: 12, tokensByModel: { "grok-4.7-low": 1000100 } },
  ];
  writeFileSync(join(home, "usage-history.jsonl"), snapshots.map(JSON.stringify).join("\n") + "\n");
  try {
    const { body, status } = await getPerf(home, {
      cfg: { providers: { cursor: { enabled: true }, ollama: { enabled: true } } },
      seams: { _modelRoster: () => ({ models: [{ provider: "cursor", model: "grok-4.7-low" }, { provider: "cursor", model: "composer-2.5" }] }) },
    });
    assert.equal(status, 200);
    const cost = JSON.parse(body).views.cost;
    const html = loadPerfViews().costScreen(cost, H, "cursor");
    assert.match(html, /grok-4\.7-low[\s\S]*?1(?:\.0)?×/);
    assert.match(html, /composer-2\.5[\s\S]*?unmeasured/);
    assert.ok(cost.sections.find((s) => s.provider === "cursor").spread.every((r) => r.provider === "cursor"));
    const unmeasured = { sections: [{ provider: "cursor", points: [], spread: [{ model: "composer-2.5", mult: null }] }] };
    assert.match(loadPerfViews().costScreen(unmeasured, H, "cursor"), /composer-2\.5[\s\S]*?unmeasured/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Antigravity /api/cost, /api/perf, cold roster defaultModels, costText, and probeProvider", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-agy-cost-"));
  mkdirSync(join(home, "runs"));
  try {
    const rawModels = readFileSync(new URL("./fixtures/antigravity/models.stdout", import.meta.url), "utf8");
    const ids = parseModels(rawModels);
    assert.equal(ids.length, 11);
    const models = ids.map((model) => ({ provider: "antigravity", model }));

    for (const path of ["/api/cost", "/api/perf"]) {
      const { status, body } = await getPerf(home, {
        path,
        cfg: { providers: { antigravity: { enabled: true } } },
        seams: { _modelRoster: () => ({ models }) },
      });
      assert.equal(status, 200, body.slice(0, 200));
      const data = JSON.parse(body);
      const cost = path === "/api/perf" ? data.views.cost : data;
      const section = cost.sections.find((s) => s.provider === "antigravity");
      assert.ok(section, `${path}: missing antigravity section`);
      assert.ok(section.spread.every((r) => r.model.startsWith("gemini-4-")));
      assert.equal(section.spread.find((r) => r.model === "gemini-4-hydrogen-low").mult, 0.5);
      assert.equal(section.spread.find((r) => r.model === "gemini-4-neon-medium").mult, 1);
      assert.ok(Math.abs(section.spread.find((r) => r.model === "gemini-4-carbon-high").mult - 4 / 3) < 1e-9);
      const html = loadPerfViews().costScreen(cost, H, "antigravity");
      assert.match(html, /0\.5×/);
      assert.match(html, /1(?:\.0)?×/);
      assert.match(html, /1\.3×/);
    }

    // Cold empty roster falls back to defaultModels (never "Not measured yet" or bare family ids).
    const cold = await getPerf(home, {
      path: "/api/cost",
      cfg: { providers: { antigravity: { enabled: true } } },
      seams: { _modelRoster: () => ({ models: [] }) },
    });
    assert.equal(cold.status, 200);
    const coldData = JSON.parse(cold.body);
    const coldSection = coldData.sections.find((s) => s.provider === "antigravity");
    assert.deepEqual(
      coldSection.spread.map((r) => r.model),
      ["gemini-4-hydrogen-medium", "gemini-4-neon-medium", "gemini-4-carbon-medium"],
    );
    assert.ok(coldSection.spread.every((r) => r.mult != null));
    assert.ok(!loadPerfViews().costScreen(coldData, H, "antigravity").includes("Not measured yet"));

    // display.money: true formats an Antigravity leaf as api-equivalent USD.
    const moneyText = costText(
      [{ provider: "antigravity", model: "gemini-4-hydrogen-low", tokens: { input: 100_000, cacheCreation: 0, cacheRead: 100_000, output: 10_000 } }],
      { home, money: true, cloudSuffix: ":cloud" },
    );
    assert.match(moneyText, /≈\$\d+\.\d+ api-eq/);

    // Executable probeProvider("antigravity", { registry: defaultProviderRegistry() }) never throws unknown provider.
    const probed = await probeProvider("antigravity", {
      config: { providers: { antigravity: { enabled: false } } },
      registry: defaultProviderRegistry(),
    });
    assert.deepEqual(probed, { id: "antigravity", ok: true, detail: null, probed: false });
  } finally { rmSync(home, { recursive: true, force: true }); }
});
