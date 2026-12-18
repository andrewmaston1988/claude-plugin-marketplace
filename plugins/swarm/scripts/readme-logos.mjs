// Writes the README's provider chips (docs/assets/<provider>.svg) from the dashboard's own
// chip renderer, so the README and the dashboard draw one mark. The raw logos are black on
// transparent and vanish on GitHub's dark theme; the chip discs read on both themes.
// Re-run after editing src/serve/logos/ or logos.js: node plugins/swarm/scripts/readme-logos.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { logosScript } from "../tests/helpers/serve-rust-bridge.mjs";

export const PROVIDERS = { claude: "Claude", ollama: "Ollama", codex: "Codex", cursor: "Cursor", antigravity: "Antigravity" };
export const ASSET_DIR = fileURLToPath(new URL("../docs/assets/", import.meta.url));

export function readmeLogos() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(logosScript(), context, { filename: "logos.js" });
  const { providerLogo } = context.window.swarmLogos;
  return Object.fromEntries(Object.entries(PROVIDERS).map(([name, label]) => [name, `${providerLogo(name, { chip: true, label })}\n`]));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(ASSET_DIR, { recursive: true });
  for (const [name, svg] of Object.entries(readmeLogos())) writeFileSync(`${ASSET_DIR}${name}.svg`, svg);
}
