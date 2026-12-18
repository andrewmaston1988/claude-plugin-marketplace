// The naming contract: swarm names the Claude provider by the product, the way it
// names Ollama, Codex, Cursor and Antigravity.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = resolve(HERE, "..");
const T0 = 1_700_000_000_000;

test("N1 a Claude usage record carries provider claude and a claude-* source", async () => {
  const { normalizeClaude } = await import("../src/usage.mjs");
  const reading = normalizeClaude({ limits: [{ kind: "session", percent: 5 }], exhausted: false });
  equal(reading.provider, "claude", "the usage record names the product");
  equal(reading.source, "claude-oauth-usage", "the live source names the product");
  const empty = normalizeClaude({});
  equal(empty.provider, "claude", "an unavailable reading still names the product");
  ok(empty.source.startsWith("claude-"), `an unavailable source names the product, got ${empty.source}`);
});

test("N2 a stored envelope written with provider anthropic reads back as claude", async () => {
  const { cachedUsageReading } = await import("../src/usage-cache.mjs");
  const dir = mkdtempSync(join(tmpdir(), "swarm-claude-naming-"));
  try {
    const cachePath = join(dir, "quota-cache.json");
    writeFileSync(cachePath, JSON.stringify({
      fetchedAt: T0,
      result: { provider: "anthropic", limits: [{ kind: "session", percent: 5 }] },
    }));
    const reading = cachedUsageReading("claude", { cachePath, now: () => T0 + 1_000 });
    equal(reading.provider, "claude", "the read-side normaliser maps the persisted provider");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N3 legacy and current graded rows form one Claude cost domain", async () => {
  const { rateCardRows, relativeCostRows } = await import("../src/cost-rate-cards.mjs");
  const card = (provider, source) => ({
    provider,
    baseModel: "claude-sonnet-5",
    unit: "published-price-relative",
    source,
    asOf: T0,
    prices: {
      "claude-sonnet-5": { input: 2, output: 10 },
      "claude-opus-5": { input: 5, output: 25 },
    },
  });
  const legacy = rateCardRows(card("anthropic", "anthropic-rate-card"), ["claude-opus-5"]);
  const current = rateCardRows(card("claude", "claude-rate-card"), ["claude-opus-5"]);
  const legacyOpus = legacy.find((row) => row.model === "claude-opus-5");
  const currentOpus = current.find((row) => row.model === "claude-opus-5");
  equal(legacyOpus.costDomain, currentOpus.costDomain,
    "a legacy card and a current card stamp one cost domain");
  equal(legacyOpus.mult, 2.5, "the legacy card prices against its own named base");
  equal(currentOpus.mult, 2.5, "the current card prices against its own named base");

  const row = (provider, model, source, value) => ({
    provider,
    model,
    unit: "published-price-relative",
    source,
    classification: "api-equivalent estimate",
    value,
    costDomain: `${provider}:published-price-relative:${source}:api-equivalent estimate`,
  });
  const rows = relativeCostRows([
    row("anthropic", "claude-sonnet-5", "anthropic-rate-card", 2),
    row("claude", "claude-opus-5", "claude-rate-card", 5),
    row("claude", "claude-haiku-4-5", "claude-rate-card", 1),
  ], { baseModels: { claude: "claude-sonnet-5" } });
  const find = (model) => rows.find((r) => r.model === model);
  equal(find("claude-opus-5").costDomain, find("claude-sonnet-5").costDomain,
    "a row stamped from a legacy source lands in the current domain");
  equal(find("claude-haiku-4-5").costDomain, find("claude-sonnet-5").costDomain,
    "a row stamped with a legacy provider lands in the current domain");
  equal(find("claude-sonnet-5").mult, 1, "the legacy base prices its own domain");
  equal(find("claude-opus-5").mult, 2.5, "a current row divides by the legacy base");
  equal(find("claude-haiku-4-5").mult, 0.5);
});

test("N5 a held usage reading paints the Claude provider by its product name", async () => {
  const { loadPage, listData, listRow } = await import("./helpers/page-harness.mjs");
  const boots = [
    { name: "with /logos.js available", logos: true },
    { name: "where /logos.js is unavailable to a token-protected page", logos: false },
  ];
  for (const boot of boots) {
    const storage = new Map(Object.entries({
      "swarm.cache:/api/usage": JSON.stringify({
        data: {
          usages: [{ provider: "anthropic", state: "ok", provenance: "live", limits: [] }],
          errors: { anthropic: "expired" },
        },
        at: 1_000_000_000,
      }),
    }));
    const payloads = [];
    const P = loadPage({
      logos: boot.logos,
      storage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => { storage.set(k, String(v)); },
        removeItem: (k) => { storage.delete(k); },
      },
      clock: () => 1_000_000_000,
      perfViews: { usageScreen: (data) => { payloads.push(data); return "<div class=\"stub\"></div>"; } },
    });
    await P.flush();
    P.respondList(listData(listRow()));
    await P.flush();
    P.location.hash = "#/usage";
    P.fireHashchange();
    await P.flush();
    equal(payloads.length, 1, `${boot.name}: the held reading paints before revalidation`);
    equal(payloads[0].usages[0].provider, "claude", `${boot.name}: the held usage record names the product`);
    deepEqual(Object.keys(payloads[0].errors), ["claude"], `${boot.name}: the held error key names the product`);
  }
});

test("N6 the logo script reuses the provider-names mapping instead of a second regex", async () => {
  const { logosScript } = await import("./helpers/serve-rust-bridge.mjs");
  const logos = readFileSync(new URL("../src/serve/logos.js", import.meta.url), "utf8");
  const providerNames = readFileSync(new URL("../src/serve/provider-names.js", import.meta.url), "utf8");
  const script = logosScript();
  ok(script.includes(providerNames), "the generated logo script prepends provider-names.js");
  equal((script.match(/replace\(\/\^anthropic\$\//g) || []).length, 1,
    "the generated logo script carries the legacy mapping once");
  equal(/replace\(\/\^anthropic\$\//.test(logos), false,
    "logos.js uses the provider-names function rather than its own regex");
});

// Every `anthropic` that survives must be on this list, with its reason. A line
// is allowed only for the file it lives in; a miss anywhere else is a leftover.
const ALLOWED = [
  { file: "src/legacy-names.mjs", match: /anthropic/i, why: "the one read-side map for persisted legacy values" },
  { file: "src/serve/provider-names.js", match: /anthropic/i, why: "inline browser script; maps the legacy provider name at page boot" },
  { file: "scripts/swarm.mjs", match: /`anthropic`$/, why: "--provider anthropic is a documented input alias" },
  { file: "src/providers.mjs", match: /ANTHROPIC_(API_KEY|BASE_URL|MODEL)/, why: "external env contract" },
  { file: "src/claude-invocation.mjs", match: /ANTHROPIC_MODEL/, why: "external env contract" },
  { file: "src/quota.mjs", match: /api\.anthropic\.com|anthropic-beta/, why: "external host and header contract" },
  { file: "src/governance.mjs", match: /only Anthropic is covered by the data agreement|non-Anthropic policy/, why: "the company is the data-agreement party" },
  { file: "skills/swarm/SKILL.md", match: /employer's covers Anthropic only/, why: "the company is the data-agreement party" },
  { file: "skills/swarm/references/setup.md", match: /which may cover Anthropic only|for a non-Anthropic provider that is normally the data agreement|for a non-Anthropic provider the gate exists for the data agreement/, why: "the company is the data-agreement party" },
  { file: "docs/setup-and-config.md", match: /a data agreement with Anthropic/, why: "the company is the data-agreement party" },
];

function sourceLines() {
  const dirs = ["src", "scripts", "hooks", "statusline", "skills", "docs"];
  const out = [];
  for (const dir of dirs) {
    const start = join(ROOT, dir);
    for (const entry of readdirSync(start, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath ?? entry.path, entry.name);
      const rel = relative(ROOT, path).split("\\").join("/");
      let text;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        continue; // an unreadable file cannot carry a name
      }
      if (text.includes("\u0000")) continue;
      text.split("\n").forEach((line, index) => {
        if (/anthropic/i.test(line)) out.push({ file: rel, line: index + 1, text: line.trim() });
      });
    }
  }
  return out;
}

test("N4 no swarm-owned anthropic name survives outside the allow-list", () => {
  const allowed = (hit) => ALLOWED.some((entry) => entry.file === hit.file && entry.match.test(hit.text));
  const leftovers = sourceLines().filter((hit) => !allowed(hit));
  equal(leftovers.length, 0,
    "rename these to Claude, or add a justified allow-list entry:\n" +
    leftovers.map((hit) => `${hit.file}:${hit.line}: ${hit.text}`).join("\n"));
});
