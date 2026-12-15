// Rate-card normalization and row derivation, kept strictly acyclic below cost.mjs
// so both modules stay well under the 500-line file-size bar with zero circular imports.
import { costObservation as validateCostObservation } from "./contracts.mjs";
import { normalizeLegacyName } from "./legacy-names.mjs";
import { RATE_CARD_SOURCES, rateCards, resolveCardPrice } from "./rate-card.mjs";

export { rateCards };

export const API_EQUIVALENT_CLASSIFICATION = "api-equivalent estimate";
export const UNPRICED_CLASSIFICATION = "unpriced";
export const METER_PROVIDER = "ollama";
export const COST_PROVIDERS = [METER_PROVIDER, ...RATE_CARD_SOURCES.map((s) => s.provider)];

export const costProvidersFor = (enabled) => COST_PROVIDERS.filter((p) => enabled.includes(p));

export function isoAsOf(value) {
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  return new Date().toISOString();
}

export function normalizeCostObservation(value, defaults = {}) {
  const input = {
    provider: value?.provider ?? defaults.provider,
    model: value?.model ?? defaults.model,
    unit: value?.unit ?? defaults.unit,
    source: value?.source ?? defaults.source,
    classification: value?.classification ?? defaults.classification,
    asOf: value?.asOf ?? defaults.asOf ?? Date.now(),
    ...(value?.value !== undefined ? { value: value.value } : defaults.value !== undefined ? { value: defaults.value } : {}),
  };
  const normalized = validateCostObservation({ ...input, asOf: isoAsOf(input.asOf) });
  return { ...value, ...normalized };
}

export function relativeCostRows(rows, { baseModel, baseModels = {} } = {}) {
  // A grade written before the rename names the provider and source with the old
  // strings; both must land in the domain a current row lands in, or one model
  // ranks twice against itself.
  const domainOf = (row) => (row.costDomain
    || `${row.provider || "legacy"}:${row.unit || "relative"}:${row.source || "unknown"}:${row.classification || UNPRICED_CLASSIFICATION}`)
    .split(":").map((part) => normalizeLegacyName(part)).join(":");
  const groups = new Map();
  for (const row of rows) {
    const domain = domainOf(row);
    const group = groups.get(domain) || [];
    group.push(row);
    groups.set(domain, group);
  }
  const out = rows.map((row) => {
    const domain = domainOf(row);
    const group = groups.get(domain) || [];
    const provider = normalizeLegacyName(row.provider) || "legacy";
    const chosen = typeof baseModel === "string" ? baseModel : baseModels[provider] || baseModels[domain];
    const base = group.find((candidate) => candidate.model === chosen && Number.isFinite(candidate.value) && candidate.value > 0);
    const mult = base && Number.isFinite(row.value) && row.value >= 0 ? row.value / base.value : null;
    return {
      ...row,
      costDomain: domain,
      ...(base ? { baseModel: base.model } : {}),
      mult,
    };
  });
  out.sort((a, b) => (a.mult ?? Infinity) - (b.mult ?? Infinity) || String(a.model).localeCompare(String(b.model)));
  return out;
}

function rateCardObservation(card, model) {
  const found = resolveCardPrice(card, model);
  const listed = Boolean(found);
  return normalizeCostObservation({
    provider: normalizeLegacyName(card.provider),
    model,
    unit: card.unit,
    source: normalizeLegacyName(card.source),
    classification: listed ? API_EQUIVALENT_CLASSIFICATION : UNPRICED_CLASSIFICATION,
    asOf: card.asOf,
    costDomain: `${normalizeLegacyName(card.provider)}:${card.unit}`,
    // The input column is the basis: swarm work is input- and cache-read dominated.
    ...(listed ? { value: found.price.input } : {}),
    ...(listed && found.price.via ? { pricedVia: found.price.via } : {}),
  });
}

export function modelsByProvider(rows = []) {
  const byProvider = {};
  for (const row of rows) {
    if (!row?.model) continue;
    const provider = row.provider || METER_PROVIDER;
    (byProvider[provider] ||= []).push(row.model);
  }
  return byProvider;
}

export function rateCardRows(card, models = []) {
  const asked = models.filter((model) => typeof model === "string" && model.trim());
  // The base model is always listed: it IS the unit. When no roster models are given,
  // prefer explicit defaultModels (seatable ids) over raw table keys.
  const fallback = Array.isArray(card.defaultModels) && card.defaultModels.length
    ? [card.baseModel, ...card.defaultModels]
    : Object.keys(card.prices);
  const named = [...new Set(asked.length ? [card.baseModel, ...asked] : fallback)];
  return relativeCostRows(
    named.map((model) => rateCardObservation(card, model)),
    { baseModels: { [normalizeLegacyName(card.provider)]: card.baseModel } },
  );
}
