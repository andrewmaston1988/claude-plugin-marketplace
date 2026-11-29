// Reader rows of the cursor-usage test plan: both endpoint bodies parse, included and
// non-seatable models split, and every failure is `unknown` with the re-save fix.
// fetch is injected throughout — nothing here touches the network.
import "./helpers/isolate-home.mjs";
import { test, after } from "node:test";
import { equal, ok, deepEqual, notEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { getCursorUsage, readCursorUsage, parseCurrentPeriod, parseDailyUsage } from "../src/cursor-usage.mjs";
import { cursorSnapshot, cursorCostRows, CURSOR_UNIT_LABEL } from "../src/cost.mjs";
import { cursorSectionLines } from "../scripts/cmd-cost.mjs";
import { createCursorProviderAdapter } from "../src/cursor.mjs";
import { cmdCursorUsage } from "../scripts/swarm.mjs";
import { normalizeCursor, usageLines } from "../src/usage.mjs";

const fixture = (name) =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/cursor-usage/${name}`, import.meta.url)), "utf8"));
const PERIOD = fixture("current-period-usage.json");
const DAILY = fixture("query-daily-usage.json");

const NOW = Date.parse("2026-11-29T02:00:00.000Z");
const PERIOD_PATH = "/dashboard/api/dashboard/get-current-period-usage";
const DAILY_PATH = "/dashboard/api/dashboard/v2/query-daily-usage";
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const RESAVE = /re-save/i;

const dir = mkdtempSync(join(tmpdir(), "swarm-cursor-usage-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Synthetic values only — the operator's real cookie is never read here.
const cookieFile = join(dir, "cursor-cookie.txt");
writeFileSync(cookieFile, "cursor_session=SYNTHETIC-SESSION; cursor-csrf-token=SYNTHETIC-CSRF\n", "utf8");

const json = (body, status = 200) => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const raw = (text, status = 200, type = "text/html") => () =>
  new Response(text, { status, headers: { "content-type": type } });
const throws = () => {
  throw new TypeError("fetch failed");
};

function fakeFetch({ period = json(PERIOD), daily = json(DAILY) } = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, init });
    const { pathname } = new URL(u);
    if (pathname === PERIOD_PATH) return period(init);
    if (pathname === DAILY_PATH) return daily(init);
    return new Response("not found", { status: 404 });
  };
  return Object.assign(fetch, { calls });
}

const callTo = (f, path) => f.calls.find((c) => new URL(c.url).pathname === path);
const read = (fetch, extra = {}) => readCursorUsage({ cookieFile, fetch, now: () => NOW, ...extra });
const withoutKey = (obj, key) => {
  const { [key]: _dropped, ...rest } = obj;
  return rest;
};
// Epoch-ms strings in the fixture; the reader may hand back a number or an ISO string.
const sameInstant = (v, ms) => {
  const n = typeof v === "number" ? v : /^\d+$/.test(String(v)) ? Number(v) : Date.parse(v);
  return n === ms;
};
const series = (model, tokens) => ({
  dimensions: { model },
  totalTokens: tokens,
  totalIncludedTokens: tokens,
  totalContractedCost: "0.0000000000",
  points: [{ dayStartTime: "2026-11-28T00:00:00.000Z", contractedCost: "0.0000000000", tokens, includedTokens: tokens }],
});

test("cost CLI renders a fixture-derived banked cycle and model rows", async () => {
  const reading = await read(fakeFetch());
  const earlier = cursorSnapshot(reading, NOW);
  const later = cursorSnapshot({ ...reading, pool: { ...reading.pool, percentUsed: reading.pool.percentUsed + 1 },
    tokensByModel: { ...reading.tokensByModel, "grok-4.7-high": reading.tokensByModel["grok-4.7-high"] + 1000 } }, NOW + 1);
  const lines = cursorSectionLines({ latest: later, rows: cursorCostRows([earlier, later]), unitLabel: CURSOR_UNIT_LABEL }).join("\n");
  ok(lines.includes(`pool: ${later.totalPercentUsed}%`) && lines.includes(`cycle resets ${reading.pool.resetAt}`));
  ok(/grok-4\.7-high\s+\d+\s+[\d.]+\s+1\.0x/.test(lines));
  ok(/grok-4\.7-low[^\n]*unmeasured/.test(lines));
  ok(/auto[^\n]*not seatable/.test(lines));
});

test("default Cursor reader banks live only, not cached or unknown", async () => {
  const home = mkdtempSync(join(tmpdir(), "cursor-bank-"));
  try {
    writeFileSync(join(home, "cursor-cookie.txt"), "cursor-csrf-token=synthetic", "utf8");
    const readUsage = createCursorProviderAdapter().capabilities.readUsage;
    const env = { SWARM_HOME: home };
    const history = join(home, "usage-history.jsonl");
    const live = await readUsage({ usageOptIn: true, env, fetch: fakeFetch() });
    equal(live.pool.provenance, "live");
    equal(readFileSync(history, "utf8").trim().split("\n").length, 1);
    equal(JSON.parse(readFileSync(history, "utf8")).provider, "cursor");
    const cached = await readUsage({ usageOptIn: true, env, fetch: () => { throw Error("unexpected fetch"); } });
    equal(cached.pool.provenance, "cached");
    equal(readFileSync(history, "utf8").trim().split("\n").length, 1);
    const empty = join(home, "unknown");
    const unknown = await readUsage({ usageOptIn: true, env: { SWARM_HOME: empty }, fetch: fakeFetch() });
    equal(unknown.pool.provenance, "unknown");
    ok(!existsSync(join(empty, "usage-history.jsonl")));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("cursor-usage banks its live reading and reuses the cache", async () => {
  const home = mkdtempSync(join(tmpdir(), "cursor-command-"));
  try {
    const fetch = fakeFetch();
    const opts = { env: { SWARM_HOME: home }, fetchImpl: fetch, write: () => {} };
    equal(await cmdCursorUsage(["--cookie", "cursor-csrf-token=synthetic"], opts), 0);
    equal(await cmdCursorUsage([], opts), 0);
    equal(fetch.calls.length, 2);
    equal(readFileSync(join(home, "usage-history.jsonl"), "utf8").trim().split("\n").length, 1);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("identical live Cursor readings do not duplicate history", async () => {
  const home = mkdtempSync(join(tmpdir(), "cursor-dedup-"));
  try {
    const env = { SWARM_HOME: home };
    const history = join(home, "usage-history.jsonl");
    const options = { env, cookieFile, force: true, now: () => NOW };
    await getCursorUsage({ ...options, fetch: fakeFetch() });
    await getCursorUsage({ ...options, fetch: fakeFetch() });
    equal(readFileSync(history, "utf8").trim().split("\n").length, 1);
    const changed = { ...PERIOD, planUsage: { ...PERIOD.planUsage, totalPercentUsed: PERIOD.planUsage.totalPercentUsed + 1 } };
    await getCursorUsage({ ...options, fetch: fakeFetch({ period: json(changed) }) });
    equal(readFileSync(history, "utf8").trim().split("\n").length, 2);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("C1 both calls hit the dashboard API base with the cookie and csrf header", async () => {
  const f = fakeFetch();
  await read(f);
  equal(f.calls.length, 2);
  for (const path of [PERIOD_PATH, DAILY_PATH]) {
    const c = callTo(f, path);
    ok(c, `called ${path}`);
    equal(new URL(c.url).host, "grok.com");
    equal(c.init.method, "POST");
    const h = new Headers(c.init.headers);
    ok(h.get("cookie").includes("cursor_session=SYNTHETIC-SESSION"));
    equal(h.get("x-csrf-token"), "SYNTHETIC-CSRF");
    ok(h.get("origin").startsWith("https://grok.com"));
    ok(h.get("referer").startsWith("https://grok.com"));
    ok(h.get("user-agent"));
    ok(c.init.signal, "bounded fetch");
  }
});

test("C2 the daily body is RFC3339 by model with no unit key", async () => {
  const f = fakeFetch();
  await read(f);
  deepEqual(JSON.parse(callTo(f, PERIOD_PATH).init.body), {});
  const body = JSON.parse(callTo(f, DAILY_PATH).init.body);
  equal(body.scope, "user");
  deepEqual(body.groupBy, ["model"]);
  deepEqual(body.filters, {});
  ok(!("unit" in body), "400 Unsupported request key: unit");
  ok(RFC3339.test(body.startTime) && RFC3339.test(body.endTime), "epoch-ms startTime is a 400");
  ok(Date.parse(body.startTime) < Date.parse(body.endTime));
});

test("C3 the period fixture reads ~72.68% of the pool, resetting at billingCycleEnd", async () => {
  const r = await read(fakeFetch());
  equal(r.pool.provenance, "live");
  ok(Math.abs(r.pool.percentUsed - PERIOD.planUsage.totalPercentUsed) < 0.01);
  ok(sameInstant(r.pool.resetAt, Number(PERIOD.billingCycleEnd)));
  equal(r.error, undefined);
});

test("C3c usage renders fixture-derived Cursor pool as a whole percent", () => {
  const usage = normalizeCursor({ pool: { ...parseCurrentPeriod(PERIOD), provenance: "live" } });
  equal(parseCurrentPeriod(PERIOD).percentUsed, PERIOD.planUsage.totalPercentUsed);
  equal(usageLines([usage])[0], "cursor weekly (account-wide): 73% — resets Fri 4 Dec, 13:02");
});
test("C3b parseCurrentPeriod reads the same pool from the body alone", () => {
  const p = parseCurrentPeriod(PERIOD);
  ok(Math.abs(p.percentUsed - PERIOD.planUsage.totalPercentUsed) < 0.01);
  ok(sameInstant(p.resetAt, Number(PERIOD.billingCycleEnd)));
});

test("C4 included fixture models carry tokens; auto and -fast are non-seatable rows", async () => {
  const r = await read(fakeFetch());
  // Non-seatable rows keep their tokens so the pool arithmetic adds up; nonSeatable flags them.
  deepEqual(Object.keys(r.tokensByModel).filter((m) => !r.nonSeatable.includes(m)).sort(), ["grok-4.7", "grok-4.7-high", "grok-4.7-low", "grok-4.7-xhigh"]);
  equal(r.tokensByModel["grok-4.7-xhigh"], 141216989);
  equal(r.tokensByModel["grok-4.7-high"], 43668121);
  equal(r.tokensByModel["grok-4.7"], 1390305);
  equal(r.tokensByModel["grok-4.7-low"], 945735);
  deepEqual([...r.nonSeatable].sort(), ["auto", "grok-4.7-high-fast"]);
});

test("C4b parseDailyUsage splits the fixture without a network", () => {
  const p = parseDailyUsage(DAILY);
  equal(p.tokensByModel["grok-4.7-high"], 43668121);
  ok(p.nonSeatable.includes("auto"));
  ok(p.nonSeatable.includes("grok-4.7-high-fast"));
});

test("C5 the seatable split follows the plan's rule for ids the fixture lacks", async () => {
  const extra = [
    series("composer-2.5", 1000),
    series("cursor-grok-4.6-high", 2000),
    series("cursor-grok-4.5-medium", 3000),
    series("cursor-grok-4.6-high-fast", 4000),
    series("grok-4.7-high-500k", 5000),
    series("gemini-3-pro", 6000),
  ];
  const r = await read(fakeFetch({ daily: json({ ...DAILY, series: [...DAILY.series, ...extra] }) }));
  equal(r.tokensByModel["composer-2.5"], 1000);
  equal(r.tokensByModel["cursor-grok-4.6-high"], 2000);
  equal(r.tokensByModel["cursor-grok-4.5-medium"], 3000);
  for (const m of ["cursor-grok-4.6-high-fast", "grok-4.7-high-500k", "gemini-3-pro"]) {
    ok(r.nonSeatable.includes(m), `${m} is non-seatable`);
    ok(m in r.tokensByModel, `${m} keeps its tokens as a non-seatable row`);
  }
});

const FAILURES = [
  ["a 401 from the period endpoint", { period: raw("", 401, "application/json") }],
  ["a 403 from the daily endpoint", { daily: raw("", 403, "application/json") }],
  ["an HTML login page", { period: raw("<!doctype html><html><body>Sign in</body></html>") }],
  ["a non-JSON 200 body", { daily: raw("upstream ok") }],
  ["a period body missing totalPercentUsed", { period: json({ ...PERIOD, planUsage: { autoPercentUsed: 1 } }) }],
  ["a period body missing billingCycleEnd", { period: json(withoutKey(PERIOD, "billingCycleEnd")) }],
  ["a daily body missing series", { daily: json(withoutKey(DAILY, "series")) }],
  ["an empty JSON object", { period: json({}) }],
  ["a network error", { period: throws }],
];

for (const [name, routes] of FAILURES) {
  test(`C6 ${name} is unknown with the re-save fix, never 0%`, async () => {
    const r = await read(fakeFetch(routes));
    equal(r.pool.provenance, "unknown");
    notEqual(r.pool.percentUsed, 0);
    ok(RESAVE.test(r.error ?? ""), `error names the fix: ${r.error}`);
  });
}

for (const [name, contents] of [
  ["a missing cookie file", null],
  ["an empty cookie file", "   \n"],
]) {
  test(`C7 ${name} is unknown with the re-save fix and makes no request`, async () => {
    const file = join(dir, `${name.replace(/\W+/g, "-")}.txt`);
    if (contents !== null) writeFileSync(file, contents, "utf8");
    const f = fakeFetch();
    const r = await readCursorUsage({ cookieFile: file, fetch: f, now: () => NOW });
    equal(r.pool.provenance, "unknown");
    notEqual(r.pool.percentUsed, 0);
    ok(RESAVE.test(r.error ?? ""), `error names the fix: ${r.error}`);
    equal(f.calls.length, 0);
  });
}
