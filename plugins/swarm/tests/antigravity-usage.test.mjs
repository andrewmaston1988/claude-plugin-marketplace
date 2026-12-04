import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  antigravityExhausted,
  parseAntigravityUsage,
  readAntigravityUsage,
  readAntigravityUsageThroughCache,
} from "../src/antigravity-usage.mjs";
import { normalizeAntigravity, normalizeProviderUsage } from "../src/usage.mjs";
import { readUsageEnvelope, USAGE_TTL_MS } from "../src/usage-cache.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/antigravity-usage/${name}`, import.meta.url), "utf8");
const NOW = Date.parse("2026-12-04T04:00:00Z");

test("parseAntigravityUsage maps gemini-5h/gemini-weekly and ignores 3p buckets", () => {
  const snap = parseAntigravityUsage(fixture("healthy.json"), { asOf: NOW });
  equal(snap.provider, "antigravity");
  equal(snap.source, "agy-usage");
  equal(snap.provenance, "live");
  equal(snap.exhausted, false);
  equal(snap.buckets.length, 2);
  const weekly = snap.buckets.find((b) => b.kind === "weekly");
  const session = snap.buckets.find((b) => b.kind === "session");
  equal(weekly.percent, 27);
  equal(weekly.resetsAt, "2026-12-10T22:27:24.000Z");
  equal(session.percent, 8);
  equal(session.resetsAt, "2026-12-04T08:27:24.000Z");

  const norm = normalizeProviderUsage("antigravity", snap);
  equal(norm.provider, "antigravity");
  equal(norm.state, "ok");
  deepEqual(norm.limits.map((l) => [l.kind, l.percent]), [["weekly", 27], ["session", 8]]);
});

test("epoch-zero reset_time normalizes to resetsAt: null and 3p-only exhaustion never exhausts Gemini", () => {
  const snap = parseAntigravityUsage(fixture("exhausted-3p-only.json"), { asOf: NOW });
  equal(snap.exhausted, false);
  const session = snap.buckets.find((b) => b.kind === "session");
  equal(session.percent, 0);
  equal(session.resetsAt, null);
  const norm = normalizeAntigravity(snap, { now: NOW });
  equal(norm.state, "ok");
  equal(norm.limits.find((l) => l.kind === "session").resetsAt, null);
});

test("5h or weekly exhaustion marks snapshot exhausted until reset_time passes", () => {
  for (const name of ["exhausted-5h.json", "exhausted-weekly.json"]) {
    const snap = parseAntigravityUsage(fixture(name), { asOf: NOW });
    equal(snap.exhausted, true, name);
    equal(normalizeAntigravity(snap, { now: NOW }).state, "exhausted", name);
  }
  // Once the exhausted 5h window's reset_time has passed, it is no longer exhausted.
  const snap5h = parseAntigravityUsage(fixture("exhausted-5h.json"), { asOf: Date.parse("2026-12-04T09:00:00Z") });
  equal(snap5h.exhausted, false);
  equal(antigravityExhausted(snap5h.buckets, Date.parse("2026-12-04T09:00:00Z")), false);
});

test("malformed / missing Gemini buckets throws on parse and yields unknown (never 0%) on read", async () => {
  throws(() => parseAntigravityUsage(fixture("malformed.json")), /no Gemini quota buckets/i);

  const cases = [
    { name: "spawn error", run: async () => { throw new Error("ENOENT"); } },
    { name: "non-zero exit", run: async () => ({ code: 1, stdout: "", stderr: "not logged in" }) },
    { name: "timeout", run: async () => ({ code: 1, stdout: "", stderr: "", timedOut: true }) },
    { name: "non-JSON stdout", run: async () => ({ code: 0, stdout: "plain text", stderr: "" }) },
    { name: "missing Gemini buckets", run: async () => ({ code: 0, stdout: fixture("malformed.json"), stderr: "" }) },
  ];
  for (const c of cases) {
    const snap = await readAntigravityUsage(
      { providers: { antigravity: { enabled: true, path: "/bin/agy" } } },
      { run: c.run, now: () => NOW },
    );
    equal(snap.provenance, "none", c.name);
    const norm = normalizeAntigravity(snap, { now: NOW });
    equal(norm.state, "unknown", `${c.name}: must be unknown, never 0%`);
    deepEqual(norm.limits, [], c.name);
    ok(norm.reason && norm.reason.length > 0, c.name);
  }
});

test("cache-only callers never spawn agy; failures record error and serve stale cache when present", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-usage-cache-"));
  const cachePath = join(dir, "antigravity-usage.json");
  try {
    let calls = 0;
    const runOk = async () => { calls += 1; return { code: 0, stdout: fixture("healthy.json"), stderr: "" }; };

    // Cache-only with empty cache: returns null and never spawns.
    const empty = await readAntigravityUsageThroughCache({ executable: "/bin/agy", run: runOk }, { cachePath, now: () => NOW, usageOptIn: false });
    equal(empty, null);
    equal(calls, 0);

    // Opt-in live read banks the cache.
    const live = await readAntigravityUsageThroughCache({ executable: "/bin/agy", run: runOk }, { cachePath, now: () => NOW, usageOptIn: true });
    equal(live.provenance, "live");
    equal(calls, 1);

    // Cache-only within TTL reads cache without spawning.
    const cached = await readAntigravityUsageThroughCache({ executable: "/bin/agy", run: runOk }, { cachePath, now: () => NOW + 60_000, usageOptIn: false });
    equal(cached.provenance, "cached");
    equal(calls, 1);

    // Past TTL with a failing live read: records error and serves stale cache.
    const failAt = NOW + USAGE_TTL_MS + 1000;
    const stale = await readAntigravityUsageThroughCache(
      { executable: "/bin/agy", run: async () => ({ code: 1, stdout: "", stderr: "network down" }) },
      { cachePath, now: () => failAt, usageOptIn: true },
    );
    equal(stale.provenance, "stale");
    match(stale.reason, /network down/);
    const env = readUsageEnvelope("antigravity", { cachePath });
    match(env.lastError, /network down/);
    equal(env.lastErrorAt, failAt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cached exhausted reading recomputes exhausted: false once resetsAt passes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-usage-reset-"));
  const cachePath = join(dir, "antigravity-usage.json");
  try {
    const beforeReset = Date.parse("2026-12-04T07:58:00Z");
    const afterReset = Date.parse("2026-12-04T08:01:00Z"); // still inside 5m TTL
    const runExhausted = async () => ({ code: 0, stdout: fixture("exhausted-5h.json"), stderr: "" });
    const live = await readAntigravityUsageThroughCache({ executable: "/bin/agy", run: runExhausted }, { cachePath, now: () => beforeReset, usageOptIn: true });
    equal(live.exhausted, true);

    const cachedAfter = await readAntigravityUsageThroughCache({ executable: "/bin/agy", run: runExhausted }, { cachePath, now: () => afterReset, usageOptIn: false });
    equal(cachedAfter.provenance, "cached");
    equal(cachedAfter.exhausted, false, "cached exhausted flag must clear once resetsAt has passed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
