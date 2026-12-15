import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

let cached;

// The memo is per process; an in-process CLI call re-reads rather than inheriting.
export function resetForTests() {
  cached = undefined;
}

export function logosScript() {
  if (cached !== undefined) return cached;
  const marks = Object.fromEntries(["claude", "codex", "ollama", "cursor", "antigravity"].map((name) => [
    name,
    readFileSync(fileURLToPath(new URL(`./logos/${name}.svg`, import.meta.url)), "utf8"),
  ]));
  const template = readFileSync(fileURLToPath(new URL("./logos.js", import.meta.url)), "utf8");
  const names = readFileSync(fileURLToPath(new URL("./provider-names.js", import.meta.url)), "utf8");
  cached = `${names}\n${template.replace("__SWARM_LOGO_SVGS__", JSON.stringify(marks))}`;
  return cached;
}
