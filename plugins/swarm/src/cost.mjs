// Cost history — append-only JSONL at ~/.swarm/usage-history.jsonl, one line per
// live usage fetch that carried measurable weekly segments. `swarm cost` splits
// the lines into weeks and derives each model's per-request meter weight
// (multiplier against the cheapest measured model), so a seat's cost can be
// read beside `swarm perf`'s quality without ever collapsing the two into one
// number.
//
// Storage and derivation share this file: the thin I/O wrappers stay wrappers,
// the maths below them is pure over parsed snapshots.

import { appendFileSync, existsSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { swarmHome } from "./config.mjs";
import { inferStoredIdentity } from "./results.mjs";
import { costObservation as validateCostObservation } from "./contracts.mjs";
import { deriveCloudName } from "./discovery.mjs";
import { dropSuperseded } from "./supersession.mjs";
import { provenanceBanner } from "./usage.mjs";
import { CURSOR_PROVIDER, CURSOR_UNIT_LABEL, cursorSnapshot, cursorCostRows } from "./cost-cursor.mjs";
import { rateCardBanner, rateCards } from "./rate-card.mjs";
import {
  API_EQUIVALENT_CLASSIFICATION,
  COST_PROVIDERS,
  METER_PROVIDER,
  UNPRICED_CLASSIFICATION,
  costProvidersFor,
  isoAsOf,
  modelsByProvider,
  normalizeCostObservation,
  rateCardRows,
  relativeCostRows,
} from "./cost-rate-cards.mjs";

export { CURSOR_PROVIDER, CURSOR_UNIT, CURSOR_UNIT_LABEL, MIN_CURSOR_DELTAS, cursorSnapshot, cursorCostRows } from "./cost-cursor.mjs";
export {
  API_EQUIVALENT_CLASSIFICATION,
  COST_PROVIDERS,
  METER_PROVIDER,
  UNPRICED_CLASSIFICATION,
  costProvidersFor,
  modelsByProvider,
  normalizeCostObservation,
  rateCardRows,
  rateCards,
  relativeCostRows,
};

export function usageHistoryPath(env = process.env) {
  return join(swarmHome(env), "usage-history.jsonl");
}

// One snapshot per line, one write per snapshot — the same line-atomic contract
// as model-scores.jsonl, so concurrent swarms cannot corrupt the history.
export function appendSnapshot(snapshot, path = usageHistoryPath()) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(snapshot) + "\n", "utf8");
}

// Only a live reading is banked; cursorSnapshot returns null for anything else.
export function recordCursorReading(reading, { now = Date.now(), path = usageHistoryPath() } = {}) {
  const snap = cursorSnapshot(reading, now);
  if (snap) {
    const last = readSnapshots(path).findLast((s) => s?.provider === CURSOR_PROVIDER);
    if (!last || last.cycle !== snap.cycle || last.totalPercentUsed !== snap.totalPercentUsed ||
        !isDeepStrictEqual(last.tokensByModel, snap.tokensByModel)) appendSnapshot(snap, path);
  }
  return snap;
}

export function readSnapshots(path) {
  if (!existsSync(path)) return [];
  const snaps = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      snaps.push(JSON.parse(line));
    } catch {
      // torn tail write from a concurrent append — skip, never abort a query
    }
  }
  return snaps;
}

// ---- derivation ──────────────────────────────────────────────────────────────
// Ported field-for-field from the operator-side cost-table arithmetic: any
// disagreement between the two on the same history is a port defect, not a
// rounding difference. Pure maths — everything below takes parsed snapshots,
// nothing reads the filesystem.

export const THIN_REQUESTS = 200;
export const DEFAULT_COST_BANDS = [2, 5];
export const METER_POINTS_UNIT = "meter-points";
export const BILLED_CLASSIFICATION = "billed";
// How far below the best frontier quality a model may sit and still be the
// "best value" pick. Arbitrary like the bands, and config for the same reason.
// This is a THRESHOLD, not a ratio: scores.mjs refuses to collapse quality and
// cost into one number, and a margin does not — a candidate must be undominated
// AND near the top AND not thin AND not a pending elder, so a cheap fluke clears
// none of the bars the ratio objection names.
export const DEFAULT_VALUE_MARGIN = 0.5;

function providerOf(snapshot, model) {
  if (typeof snapshot?.provider === "string" && snapshot.provider.trim()) return snapshot.provider.trim().toLowerCase();
  if (typeof model?.provider === "string" && model.provider.trim()) return model.provider.trim().toLowerCase();
  return inferStoredIdentity(model?.model || model)?.provider || null;
}

function identityOf(snapshot, segment) {
  const model = typeof segment === "string" ? segment : segment?.model;
  const provider = providerOf(snapshot, segment);
  return { provider, model };
}

function identityKey(identity) {
  return JSON.stringify([identity.provider || null, identity.model]);
}

function metadataOf(snapshot, segment, identity) {
  const unit = segment?.unit || snapshot?.unit || METER_POINTS_UNIT;
  const classification = segment?.classification || snapshot?.classification || UNPRICED_CLASSIFICATION;
  const metadata = {
    ...(identity.provider ? { provider: identity.provider } : {}),
    model: identity.model,
    ...(segment?.runner || snapshot?.runner ? { runner: segment?.runner || snapshot.runner } : {}),
    unit,
    source: segment?.source || snapshot?.source || (identity.provider === "ollama" ? "ollama-settings" : "provider-usage"),
    classification,
    asOf: isoAsOf(segment?.asOf || snapshot?.asOf || snapshot?.fetchedAt),
    costDomain: segment?.costDomain || snapshot?.costDomain || `${identity.provider || "legacy"}:${unit}:${classification}`,
  };
  // New observations use the shared contract. Old model-only snapshots remain
  // readable, but their missing provider stays visible instead of being guessed.
  if (metadata.provider) return { ...metadata, ...validateCostObservation(metadata) };
  return metadata;
}

export function codexUnpricedObservation(model, { source = "codex-app-server", asOf = Date.now() } = {}) {
  return normalizeCostObservation({
    provider: "codex",
    model,
    unit: "usd",
    source,
    classification: UNPRICED_CLASSIFICATION,
    asOf,
  });
}

function meterSegments(snapshot) {
  return Array.isArray(snapshot?.weeklyModels) ? snapshot.weeklyModels : [];
}

function segmentKey(snapshot, segment) {
  return identityKey(identityOf(snapshot, segment));
}

// Split snapshots into weeks. Within a week a model's cumulative `requests`
// only ever RISES, so a count falling between two consecutive snapshots proves
// a reset happened between them — exact, no threshold, unlike watching
// weeklyPctUsed fall (an arbitrary margin that misses a boundary whenever the
// new week climbs past the old one's last reading). A model present in one
// snapshot and absent from the next proves a reset as surely: the page's model
// list is cumulative within a week, so disappearance is not an option mid-week.
export function splitWeeks(snaps) {
  if (!snaps.length) return [];
  const reqsOf = (s) => new Map(meterSegments(s).map((m) => [segmentKey(s, m), m.requests]));
  const weeks = [];
  let cur = [snaps[0]];
  for (let i = 1; i < snaps.length; i++) {
    const before = reqsOf(snaps[i - 1]);
    const after = reqsOf(snaps[i]);
    let reset = false;
    for (const [model, n] of after) {
      if (before.has(model) && n < before.get(model)) { reset = true; break; }
    }
    if (!reset) {
      for (const model of before.keys()) {
        if (!after.has(model)) { reset = true; break; }
      }
    }
    if (reset) {
      weeks.push(cur);
      cur = [];
    }
    cur.push(snaps[i]);
  }
  weeks.push(cur);
  return weeks;
}

// One reading per model per week, from that week's LAST snapshot — within a
// week the snapshots are repeated views of one running total, so a flat mean
// double-counts and weights the result by how often someone happened to
// fetch. `weeklyPctUsed x share` is the absolute figure; weeklyPctUsed cancels
// in any ratio between two models. A 0.0% share is "below the page's 0.1%
// resolution", not "free" — the row is still listed (a silent drop reads as
// never-used) but its cost stays unmeasured.
export function costPerModel(snaps) {
  const readings = new Map();
  for (const wk of splitWeeks(snaps)) {
    const last = wk[wk.length - 1];
    const pct = last.weeklyPctUsed ?? 0;
    for (const m of meterSegments(last)) {
      if (!m.requests) continue;
      const measured = m.meterSharePct > 0;
      const ptsPerReq = measured ? (pct * m.meterSharePct) / 100 / m.requests : null;
      const identity = identityOf(last, m);
      const key = identityKey(identity);
      if (!readings.has(key)) readings.set(key, { identity, metadata: metadataOf(last, m, identity), rows: [] });
      readings.get(key).rows.push({ requests: m.requests, ptsPerReq });
    }
  }
  const rows = [];
  for (const { identity, metadata, rows: rs } of readings.values()) {
    const reqs = rs.reduce((a, r) => a + r.requests, 0);
    // Weight over the weeks that produced a figure: a week below the page's
    // resolution contributes its requests to the total but cannot contribute
    // a rate — unknown, not zero.
    const seen = rs.filter((r) => r.ptsPerReq != null);
    const seenReqs = seen.reduce((a, r) => a + r.requests, 0);
    rows.push({
      ...metadata,
      ptsPerReq: seenReqs ? seen.reduce((a, r) => a + r.ptsPerReq * r.requests, 0) / seenReqs : null,
      requests: reqs,
      // The requests that actually PRODUCED the rate. The confidence gate reads
      // this one — an unmeasurable week must not buy a model the credibility
      // of volume it never contributed.
      measuredRequests: seenReqs,
      weeks: rs.length,
      measuredWeeks: seen.length,
    });
  }
  return rows;
}

// Multipliers relative to the cheapest model with >= THIN_REQUESTS measured
// requests. The floor must be a MEASURED model. An empty eligible set (nothing
// measured thick yet) has no floor: Math.min over nothing is Infinity, and
// pts/Infinity would fabricate a 0x cost for every measured model. Likewise a
// zero ptsPerReq (an empty meter) is not a free model.
export function multipliers(rows) {
  const domainOf = (r) => r.costDomain || `${r.provider || "legacy"}:${r.unit || METER_POINTS_UNIT}:${r.classification || "legacy"}`;
  const meter = (r) => !r.unit || r.unit === METER_POINTS_UNIT || r.unit === "quota-weight" || r.unit === "meter-points/request";
  const byDomain = new Map();
  for (const row of rows) {
    const domain = domainOf(row);
    const group = byDomain.get(domain) || [];
    group.push(row);
    byDomain.set(domain, group);
  }
  const floors = new Map();
  for (const [domain, group] of byDomain) {
    const eligible = group.filter((r) => meter(r) && r.measuredRequests >= THIN_REQUESTS && r.ptsPerReq != null && r.ptsPerReq > 0);
    floors.set(domain, eligible.length ? Math.min(...eligible.map((r) => r.ptsPerReq)) : null);
  }
  const out = rows.map((r) => {
    const floor = floors.get(domainOf(r));
    return {
      ...r,
      costDomain: domainOf(r),
      mult: meter(r) && floor != null && r.ptsPerReq != null && r.ptsPerReq > 0 ? r.ptsPerReq / floor : null,
    };
  });
  // Unmeasured rows sort last; they are listed to be seen, not ranked.
  out.sort((a, b) => (b.mult ?? -1) - (a.mult ?? -1));
  return out;
}

// usage-history.jsonl is the Ollama meter's history. Its legacy rows predate
// provider-qualified identities and therefore contain bare model names; at
// this known Ollama boundary, map those names to the roster's cloud form and
// make the inferred provider explicit. Provider-qualified non-Ollama rows are
// already in their canonical form and must pass through unchanged.
export function ollamaCloudCostRows(snaps, cloudSuffix = ":cloud") {
  const canonical = snaps.map((snapshot) => ({
    ...snapshot,
    weeklyModels: meterSegments(snapshot).map((segment) => {
      const provider = segment?.provider || snapshot?.provider;
      if (provider && provider !== "ollama") return segment;
      const unit = segment?.unit || snapshot?.unit || METER_POINTS_UNIT;
      const classification = segment?.classification || snapshot?.classification || UNPRICED_CLASSIFICATION;
      return {
        ...segment,
        provider: "ollama",
        model: deriveCloudName(segment.model, cloudSuffix),
        costDomain: `ollama:${unit}:${classification}`,
      };
    }),
  }));
  return multipliers(costPerModel(canonical));
}

// ---- cross-provider cost dispatch ────────────────────────────────────────────
export function costRowsFor(provider, { models = [], snaps = [], cards = rateCards() } = {}) {
  const card = cards[provider];
  if (card) return rateCardRows(card, models);
  if (provider === METER_PROVIDER) return ollamaCloudCostRows(snaps);
  if (provider === CURSOR_PROVIDER) return cursorCostRows(snaps, models);
  return [];
}

export function costUnitLabel(provider = METER_PROVIDER, { cards = rateCards() } = {}) {
  const card = cards[provider];
  if (provider === CURSOR_PROVIDER) return CURSOR_UNIT_LABEL;
  return card
    ? `published price, relative (${card.baseModel} = 1x)`
    : `measured meter points/request, relative to the cheapest model with >=${THIN_REQUESTS} requests`;
}

export function costSections({ providers, models = {}, snaps = [], cloudSuffix = ":cloud", cards = rateCards() } = {}) {
  return providers.map((provider) => {
    const card = cards[provider];
    const rows = costRowsFor(provider, { models: models[provider] || [], snaps, cards });
    const kept = dropSuperseded(rows, {
      providerKey: (row) => row.provider || "unqualified",
      keep: (row) => row.model === card?.baseModel,
      cloudSuffix,
    });
    return {
      provider,
      unit: costUnitLabel(provider, { cards }),
      rows: kept,
      hidden: rows.length - kept.length,
      banner: card ? rateCardBanner(card) : [],
    };
  });
}

// Cost band for surfacing: 1 cheap, 2 mid, 3 expensive. Unmeasured is null.
export function band(mult, bands = DEFAULT_COST_BANDS) {
  if (mult == null || !Number.isFinite(mult)) return null;
  if (mult < bands[0]) return 1;
  if (mult <= bands[1]) return 2;
  return 3;
}

// Dashboard coins: 1–5 across ONE provider's own measured range (cheapest 1,
// dearest 5), spaced on a log scale because multipliers span orders of magnitude.
// Providers never share an axis, so a mid-priced Claude model is not squashed by
// a 273× Ollama outlier. A provider with a single price reads 1. Unmeasured is null.
export const MAX_COINS = 5;
export function coins(mult, range) {
  if (!range || mult == null || !Number.isFinite(mult) || mult <= 0) return null;
  if (range.hi <= range.lo) return 1;
  const t = Math.log(mult / range.lo) / Math.log(range.hi / range.lo);
  return 1 + Math.round(Math.max(0, Math.min(1, t)) * (MAX_COINS - 1));
}

// The band boundaries are arbitrary numbers, so they are config
// (`providers.ollama.cloud.ollama.costBands`), not constants. Anything malformed falls
// back to the default rather than inventing an edge out of a string.
export function resolveValueMargin(value, fallback = DEFAULT_VALUE_MARGIN) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveBands(value, fallback = DEFAULT_COST_BANDS) {
  return Array.isArray(value) && value.length === 2
    && value.every((n) => typeof n === "number" && Number.isFinite(n) && n > 0)
    ? [...value]
    : fallback;
}
