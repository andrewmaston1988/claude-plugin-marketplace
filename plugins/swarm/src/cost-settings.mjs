import { getConfig } from "./config.mjs";
import { providerConfig, enabledProviderIds } from "./providers.mjs";
import { defaultProviderRegistry } from "./default-providers.mjs";
import { rateCardStorePath } from "./rate-card.mjs";
import {
  resolveBands, costRowsFor, costProvidersFor, modelsByProvider, readSnapshots, usageHistoryPath, rateCards, CURSOR_PROVIDER,
} from "./cost.mjs";

// The cached roster, grouped by provider — what `swarm cost` asks each provider
// to price. A model the table does not list still gets a row, marked unpriced.
// Band edges, the value margin and the cloud suffix are config, shared with the
// dashboard's server — one source, never two.
export async function costBands(cfg = getConfig()) {
  return resolveBands(providerConfig(cfg, "ollama")?.cloud?.ollama?.costBands);
}

export const cloudSuffixOf = (cfg) => providerConfig(cfg, "ollama")?.cloudSuffix || ":cloud";

export function seatCostProviders(enabled) {
  const providers = costProvidersFor(enabled);
  if (enabled.includes(CURSOR_PROVIDER) && !providers.includes(CURSOR_PROVIDER)) providers.push(CURSOR_PROVIDER);
  return providers;
}

// The one cost source for seating. Comparisons stay inside each row's costDomain.
export async function seatCostRows({ cfg = getConfig(), env = process.env, registry = defaultProviderRegistry(), models = [] } = {}) {
  const providers = seatCostProviders(enabledProviderIds(cfg, registry));
  const snaps = readSnapshots(usageHistoryPath(env));
  const cards = rateCards(rateCardStorePath(env));
  const roster = modelsByProvider(models);
  return providers.flatMap((provider) => costRowsFor(provider, { models: roster[provider] || [], snaps, cards }));
}

export async function costSettings(cfg = getConfig()) {
  const ollama = providerConfig(cfg, "ollama");
  return { bands: await costBands(cfg), valueMargin: ollama?.cloud?.ollama?.valueMargin, cloudSuffix: cloudSuffixOf(cfg) };
}
