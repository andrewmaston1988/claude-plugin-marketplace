// A corrupt roster once threw out of the reader and 500ed the request.
// The dashboard's cost view reads that roster, so without a catch the throw escapes
// the request and 500s a page whose only job is display. The row drives the real
// endpoint, not the helper: a unit test on costRoster would pass with the catch
// removed from the request path.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import http from "node:http";
import { createServer } from "../src/serve/server.mjs";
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
      http.get({ host: "127.0.0.1", port, path: "/api/perf" }, (res) => {
        let body = "";
        res.on("data", (d) => { body += d; });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      }).on("error", reject);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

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
