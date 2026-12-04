import { createDefaultProviderRegistry } from "./providers.mjs";
import { defaultCodexProviderAdapter } from "./codex.mjs";
import { createOllamaProviderAdapter } from "./discovery.mjs";
import { cursorProvider } from "./cursor.mjs";
import { antigravityProvider } from "./antigravity.mjs";

// Lives apart from providers.mjs because codex.mjs imports providers.mjs.
// Cursor and Antigravity register here, not in providers.mjs: `enabled` reads
// config.default.json (false), so neither spawns anything until opted in.
export function defaultProviderRegistry({ additionalProviders = [] } = {}) {
  const ollama = createOllamaProviderAdapter();
  return createDefaultProviderRegistry({
    codexAdapter: defaultCodexProviderAdapter,
    ollamaCapabilities: ollama.capabilities,
    additionalProviders: [cursorProvider, antigravityProvider, ...additionalProviders],
  });
}
