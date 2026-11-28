import { createDefaultProviderRegistry } from "./providers.mjs";
import { defaultCodexProviderAdapter } from "./codex.mjs";
import { createOllamaProviderAdapter } from "./discovery.mjs";
import { cursorProvider } from "./cursor.mjs";

// Lives apart from providers.mjs because codex.mjs imports providers.mjs.
// Cursor registers here, not in providers.mjs: its `enabled` reads providers.cursor,
// which config.default.json keeps false, so it spawns nothing until opted in.
export function defaultProviderRegistry({ additionalProviders = [] } = {}) {
  const ollama = createOllamaProviderAdapter();
  return createDefaultProviderRegistry({
    codexAdapter: defaultCodexProviderAdapter,
    ollamaCapabilities: ollama.capabilities,
    additionalProviders: [cursorProvider, ...additionalProviders],
  });
}
