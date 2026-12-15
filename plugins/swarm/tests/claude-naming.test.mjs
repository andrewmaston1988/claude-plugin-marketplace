// The naming contract: swarm names the Claude provider by the product, the way it
// names Ollama, Codex, Cursor and Antigravity. "anthropic" survives only where it is
// someone else's contract (the API env vars, host and header), a documented input
// alias, or the company named as the data-agreement party.
//
// The three value assertions are read-side: writers emit `claude`, and one
// normaliser accepts the values swarm already persisted before the rename.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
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
  const { relativeCostRows } = await import("../src/cost-rate-cards.mjs");
  const base = {
    unit: "published-price-relative",
    classification: "api-equivalent estimate",
  };
  const rows = relativeCostRows([
    { ...base, provider: "claude", model: "claude-sonnet-5", source: "anthropic-rate-card", value: 2 },
    { ...base, provider: "claude", model: "claude-opus-5", source: "claude-rate-card", value: 5 },
    { ...base, provider: "anthropic", model: "claude-haiku-4-5", source: "claude-rate-card", value: 1 },
  ], { baseModel: "claude-sonnet-5" });
  const domainOf = (model) => rows.find((row) => row.model === model).costDomain;
  equal(domainOf("claude-opus-5"), domainOf("claude-sonnet-5"),
    "a legacy source lands in the same domain as the current one");
  equal(domainOf("claude-haiku-4-5"), domainOf("claude-sonnet-5"),
    "a legacy provider lands in the same domain as the current one");
});

// Every `anthropic` that survives must be on this list, with its reason. A line
// is allowed only for the file it lives in; a miss anywhere else is a leftover.
const ALLOWED = [
  { file: "src/legacy-names.mjs", match: /anthropic/i, why: "the one read-side map for persisted legacy values" },
  { file: "src/serve/logos.js", match: /anthropic/i, why: "browser script; cannot import the normaliser, keeps its one-line regex" },
  { file: "scripts/swarm.mjs", match: /selected === "anthropic"|`anthropic`, so either name selects it/, why: "--provider anthropic is a documented input alias" },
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
