import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_RATE_CARD_SEED,
  RATE_CARD_FAILED_BACKOFF_HOURS,
  RATE_CARD_SOURCES,
  assertPlausible,
  diffPrices,
  overlayRateCard,
  readRateCardStore,
  refreshRateCards,
  refreshStaleRateCards,
} from "../src/rate-card.mjs";
import { parseGeminiPricing } from "../src/rate-card-parse.mjs";

const geminiFixture = readFileSync(new URL("./fixtures/gemini-pricing.md.txt", import.meta.url), "utf8");
const source = RATE_CARD_SOURCES.find((s) => s.provider === "antigravity");

test("antigravity refresh fetches Gemini pricing, passes assertPlausible, and banks store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-rc-refresh-"));
  const path = join(dir, "rate-cards.json");
  try {
    const summaries = await refreshRateCards({
      providers: [source],
      path,
      _fetch: async () => ({ ok: true, text: async () => geminiFixture }),
      now: new Date("2026-12-03T12:00:00Z"),
    });
    deepEqual(summaries.map((s) => s.provider), ["antigravity"]);
    equal(summaries[0].rows, 6);
    const store = readRateCardStore(path);
    equal(store.antigravity.prices["gemini-4-neon"].input, 3);
    equal(store.antigravity.prices["gemini-4-hydrogen"].cachedInput, 0.075);
    equal(store.antigravity.prices["gemini-4-carbon"].output, 20);
    const card = overlayRateCard(ANTIGRAVITY_RATE_CARD_SEED, store.antigravity);
    equal(card.baseModel, "gemini-4-neon-medium");
    ok(card.suffixRe instanceof RegExp);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("antigravity refresh rejects a page missing baseModel family and records backoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-rc-base-"));
  const path = join(dir, "rate-cards.json");
  try {
    const withoutNeon = geminiFixture.replace(/## Gemini 4 Neon[\s\S]*?(?=## Gemini 4 Hydrogen)/, "");
    const parsed = parseGeminiPricing(withoutNeon);
    ok(!parsed["gemini-4-neon"]);
    await rejects(
      () => refreshRateCards({
        providers: [source],
        path,
        _fetch: async () => ({ ok: true, text: async () => withoutNeon }),
        now: new Date("2026-12-03T12:00:00Z"),
      }),
      /does not price gemini-4-neon-medium/,
    );
    const store = readRateCardStore(path);
    equal(store.antigravity.lastFailedAt, "2026-12-03T12:00:00.000Z");

    // Within backoff window, refreshStaleRateCards skips fetching antigravity.
    let fetches = 0;
    const within = Date.parse("2026-12-03T12:00:00Z") + (RATE_CARD_FAILED_BACKOFF_HOURS * 3600e3) / 2;
    const r = await refreshStaleRateCards({
      out: () => {},
      err: () => {},
      path,
      _fetch: async () => { fetches += 1; return { ok: true, text: async () => geminiFixture }; },
      now: within,
      enabled: ["antigravity"],
    });
    equal(r.skipped, true);
    equal(fetches, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertPlausible and diffPrices resolve Antigravity effort-suffixed ids via resolveCardPrice", () => {
  const parsed = parseGeminiPricing(geminiFixture);
  assertPlausible("antigravity", parsed, ANTIGRAVITY_RATE_CARD_SEED);
  const diff = diffPrices(
    { "gemini-4-neon": { input: 3, cachedInput: 0.15, output: 15 } },
    { "gemini-4-neon": { input: 3, cachedInput: 0.15, output: 15 }, "gemini-4-neon-medium": { input: 3, cachedInput: 0.15, output: 15 } },
    ANTIGRAVITY_RATE_CARD_SEED,
  );
  deepEqual(diff, []);
});
