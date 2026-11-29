// Seating reads every provider's cost, not only Ollama's. The pins run through the
// real surfaces (seatCheck = `swarm validate`'s seats block, `swarm perf --overall`,
// `swarm models`, `swarm cost`) with NO Ollama usage snapshot unless a case writes
// one — the state the reporting session was in when every Claude, Codex and Cursor
// seat read "cost unmeasured" and the dominated-seat refusal never fired.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCliInProcess } from "./helpers/cli.mjs";
import { snap, seg } from "./helpers/cost-snapshots.mjs";
import { seatCheck } from "../src/seat-check.mjs";
import { writeRosterEntry } from "../src/roster.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { cmdModels } from "../scripts/swarm.mjs";
import { frontier } from "../src/scores.mjs";

const M = 1e6;
const CFG = {
  grading: { enabled: true },
  providers: {
    claude: { enabled: true, allowedRoots: [tmpdir()] },
    codex: { enabled: true, allowedRoots: [tmpdir()] },
    cursor: { enabled: true, allowedRoots: [tmpdir()] },
    ollama: { enabled: true, allowedRoots: [tmpdir()] },
  },
  concurrency: 1,
};

const gradedRow = (provider, model, score, i) => ({
  provider, resultsDir: `C:/runs/${model}-${i}`, leaf: `l${i}`, model, domain: "node", outcome: "completed",
  grades: { adherence: score, handoff: score, truthfulness: score, depth: score },
  note: "x", assessedBy: { session: "s1", date: "2026-11-15" },
});
const store = (provider, model, score, n) => Array.from({ length: n }, (_, i) => gradedRow(provider, model, score, i));
const plan = (...seats) => ({ tasks: seats.map(([provider, model], i) => ({ id: `t${i}`, prompt: "x", provider, model })) });

// A fresh home per case: scores, usage history and roster are all files under it.
function world({ rows = [], history = [], roster = {} } = {}) {
  const home = process.env.SWARM_HOME;
  for (const name of ["model-scores.jsonl", "usage-history.jsonl", "models-cache.json"]) rmSync(join(home, name), { force: true });
  writeFileSync(join(home, "model-scores.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  if (history.length) writeFileSync(join(home, "usage-history.jsonl"), history.map((s) => JSON.stringify(s)).join("\n") + "\n");
  for (const [provider, models] of Object.entries(roster)) {
    writeRosterEntry(provider, { hydratedAt: Date.now(), source: null, models: models.map((model) => ({ provider, model })) });
  }
}

// Cursor pool history: low charges 1 pool-% per Mtok, high 4 — so high reads 4x.
const cursorSnap = (i, pct, low, high) => ({
  provider: "cursor", fetchedAt: `2026-11-2${i}T00:00:00Z`, cycle: "2026-12-01T00:00:00.000Z", totalPercentUsed: pct,
  tokensByModel: { "grok-4.7-low": low * M, "grok-4.7-high": high * M }, nonSeatable: [],
});
const CURSOR_HISTORY = [cursorSnap(1, 0, 0, 0), cursorSnap(2, 1, 1, 0), cursorSnap(3, 5, 1, 1)];

const lineFor = (lines, model) => lines.find((l) => l.startsWith(`  ${model} (`) || l.startsWith(`  ${model.replace("/", "/")} (`));

test("validate seats block: Claude, Codex and Cursor seats read a cost band with no Ollama snapshot", async () => {
  world({
    history: CURSOR_HISTORY,
    rows: [
      ...store("claude", "claude-sonnet-5", 8, 3), ...store("claude", "claude-opus-5", 8, 3),
      ...store("codex", "gpt-6-luna", 8, 3), ...store("codex", "gpt-6.2-sol", 8, 3),
      ...store("cursor", "grok-4.7-low", 8, 3), ...store("cursor", "grok-4.7-high", 8, 3),
    ],
  });
  const { lines } = await seatCheck(plan(
    ["claude", "claude-sonnet-5"], ["claude", "claude-opus-5"],
    ["codex", "gpt-6-luna"], ["codex", "gpt-6.2-sol"],
    ["cursor", "grok-4.7-low"], ["cursor", "grok-4.7-high"],
  ), CFG);
  const text = lines.join("\n");
  const cost = (model) => /cost (\$+|unmeasured)/.exec(lineFor(lines, model) || "")?.[1];
  equal(cost("claude/claude-sonnet-5"), "$", text);
  equal(cost("claude/claude-opus-5"), "$$", `opus-5 is 2.5x the base: ${text}`);
  equal(cost("codex/gpt-6-luna"), "$", text);
  equal(cost("codex/gpt-6.2-sol"), "$$$", `sol is 10x the base: ${text}`);
  equal(cost("cursor/grok-4.7-low"), "$", text);
  equal(cost("cursor/grok-4.7-high"), "$$", `high is 4x the floor: ${text}`);
  ok(!/blind/i.test(text), `priced seats are not blind seating:\n${text}`);
});

test("validate refuses a Claude seat dominated inside Claude's own cost domain", async () => {
  world({
    rows: [...store("claude", "claude-opus-5", 6, 40), ...store("claude", "claude-sonnet-5", 9, 40)],
    roster: { claude: ["claude-sonnet-5"] },
  });
  const { refusals } = await seatCheck(plan(["claude", "claude-opus-5"]), CFG);
  equal(refusals.length, 1, JSON.stringify(refusals));
  equal(refusals[0].model, "claude/claude-opus-5");
  equal(refusals[0].dominatedBy, "claude/claude-sonnet-5");
});

test("validate refuses a Codex seat dominated inside Codex's own cost domain", async () => {
  world({
    rows: [...store("codex", "gpt-6.2-sol", 6, 40), ...store("codex", "gpt-6-luna", 9, 40)],
    roster: { codex: ["gpt-6-luna"] },
  });
  const { refusals } = await seatCheck(plan(["codex", "gpt-6.2-sol"]), CFG);
  equal(refusals.length, 1, JSON.stringify(refusals));
  equal(refusals[0].model, "codex/gpt-6.2-sol");
  equal(refusals[0].dominatedBy, "codex/gpt-6-luna");
});

// Cost never ranks across providers: a cheap, better Ollama or Claude row is in
// another unit, so it cannot dominate an expensive Codex seat.
test("validate: a Codex seat is never dominated by an Ollama or Claude row", async () => {
  world({
    history: [snap(1, [seg("champ", 2000, 10), seg("other", 2000, 60)], 50)],
    rows: [
      ...store("codex", "gpt-6.2-sol", 6, 40),
      ...store("ollama", "champ:cloud", 9, 40), ...store("ollama", "other:cloud", 9, 40),
      ...store("claude", "claude-sonnet-5", 9, 40),
    ],
    roster: { ollama: ["champ:cloud", "other:cloud"] },
  });
  const { refusals, lines } = await seatCheck(plan(["codex", "gpt-6.2-sol"], ["claude", "claude-sonnet-5"], ["ollama", "champ:cloud"]), CFG);
  deepEqual(refusals, [], lines.join("\n"));
  ok(/gpt-6\.2-sol[^\n]*cost \$\$\$/.test(lines.join("\n")), `sol must be priced, or the pin is vacuous:\n${lines.join("\n")}`);
});

test("validate: when no seated model has a cost, one blind-seating line says so and why", async () => {
  world({ rows: store("ollama", "dom:cloud", 7, 3) });
  const { lines } = await seatCheck(plan(["ollama", "dom:cloud"]), CFG);
  const blind = lines.filter((l) => /blind/i.test(l));
  equal(blind.length, 1, lines.join("\n"));
  ok(/ollama/i.test(blind[0]) && /usage/i.test(blind[0]), `names the provider and the missing reading: ${blind[0]}`);
});

test("validate: a Cursor seat with no pool snapshot is blind because there is no reading", async () => {
  world({ rows: store("cursor", "composer-2.5", 7, 3) });
  const { lines } = await seatCheck(plan(["cursor", "composer-2.5"]), CFG);
  const blind = lines.filter((l) => /blind/i.test(l));
  equal(blind.length, 1, lines.join("\n"));
  ok(/no Cursor pool reading yet/.test(blind[0]), blind[0]);
  ok(!/too few in-cycle deltas/.test(blind[0]), blind[0]);
});

test("validate: a Cursor seat with a snapshot but no in-cycle delta is blind because the weight cannot be fit", async () => {
  const one = {
    provider: "cursor", fetchedAt: "2026-11-21T00:00:00Z", cycle: "2026-12-01T00:00:00.000Z",
    totalPercentUsed: 3, tokensByModel: { "composer-2.5": M }, nonSeatable: [],
  };
  world({ rows: store("cursor", "composer-2.5", 7, 3), history: [one] });
  const { lines } = await seatCheck(plan(["cursor", "composer-2.5"]), CFG);
  const blind = lines.filter((l) => /blind/i.test(l));
  equal(blind.length, 1, lines.join("\n"));
  ok(/too few in-cycle deltas to fit a weight/.test(blind[0]), blind[0]);
  ok(!/no Cursor pool reading yet/.test(blind[0]), blind[0]);
});

test("validate: one priced seat among unpriced ones is not blind seating", async () => {
  world({ rows: [...store("ollama", "dom:cloud", 7, 3), ...store("claude", "claude-sonnet-5", 7, 3)] });
  const { lines } = await seatCheck(plan(["ollama", "dom:cloud"], ["claude", "claude-sonnet-5"]), CFG);
  ok(!lines.some((l) => /blind/i.test(l)), lines.join("\n"));
});

test("the cost source is one list: every enabled provider's rows, each in its own domain", async () => {
  const { seatCostRows } = await import("../src/cost-settings.mjs");
  world({ history: [snap(1, [seg("champ", 2000, 10)], 50), ...CURSOR_HISTORY] });
  const rows = await seatCostRows({
    cfg: CFG, registry: defaultProviderRegistry(),
    models: [{ provider: "claude", model: "claude-sonnet-5" }, { provider: "codex", model: "gpt-6-luna" }, { provider: "cursor", model: "composer-2.5" }],
  });
  const domainsOf = (p) => new Set(rows.filter((r) => r.provider === p).map((r) => r.costDomain));
  for (const p of ["ollama", "claude", "codex", "cursor"]) {
    ok(domainsOf(p).size === 1 && ![...domainsOf(p)][0].startsWith("legacy"), `${p}: ${[...domainsOf(p)]}`);
  }
  ok(rows.every((r) => r.costDomain), "no row leaves the source without a domain");
  const only = await seatCostRows({ cfg: { ...CFG, providers: { ...CFG.providers, codex: { enabled: false }, cursor: { enabled: false } } }, registry: defaultProviderRegistry(), models: [] });
  ok(!only.some((r) => r.provider === "codex" || r.provider === "cursor"), "a disabled provider contributes no row");
});

test("frontier: dominance compares only inside one costDomain", () => {
  const rows = [...store("codex", "gpt-6.2-sol", 6, 5), ...store("claude", "claude-sonnet-5", 9, 5)];
  const costs = [
    { provider: "codex", model: "gpt-6.2-sol", mult: 10, costDomain: "codex:published-price-relative" },
    { provider: "claude", model: "claude-sonnet-5", mult: 1, costDomain: "claude:published-price-relative" },
  ];
  const [sol, sonnet] = ["gpt-6.2-sol", "claude-sonnet-5"].map((m) => frontier(rows, costs).find((e) => e.model === m));
  equal(sol.dominatedBy, null, "a cheaper, better row in ANOTHER domain is not a dominator");
  ok(sol.onFrontier && sonnet.onFrontier);
});

test("swarm perf --overall: Claude and Codex rows show a cost band and a frontier mark from their rate cards", async () => {
  world({ rows: [...store("claude", "claude-sonnet-5", 8, 6), ...store("claude", "claude-opus-5", 5, 6), ...store("codex", "gpt-6-luna", 8, 6)] });
  const dir = mkdtempSync(join(tmpdir(), "seat-cost-perf-"));
  try {
    writeFileSync(join(process.env.SWARM_HOME, "config.json"), JSON.stringify(CFG));
    const r = await runCliInProcess(["perf", "--overall"], { cwd: dir, env: { SWARM_HOME: process.env.SWARM_HOME } });
    equal(r.status, 0, r.stderr);
    const line = (m) => r.stdout.split("\n").find((l) => l.trimStart().startsWith(m + " "));
    ok(/ \$ +\*/.test(line("claude-sonnet-5")), `sonnet: ${line("claude-sonnet-5")}`);
    ok(/ \$\$ +dom (claude\/)?claude-sonnet-5/.test(line("claude-opus-5")), `opus: ${line("claude-opus-5")}`);
    ok(/ \$ +\*/.test(line("gpt-6-luna")), `luna: ${line("gpt-6-luna")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(process.env.SWARM_HOME, "config.json"), { force: true });
  }
});

test("swarm models: a Claude, Codex or Cursor model shows its multiplier, not a dash", async () => {
  const home = mkdtempSync(join(tmpdir(), "seat-cost-models-"));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "usage-history.jsonl"), CURSOR_HISTORY.map((s) => JSON.stringify(s)).join("\n") + "\n");
  const env = { ...process.env, SWARM_HOME: home, HOME: home, USERPROFILE: home };
  const registry = defaultProviderRegistry();
  const cached = (provider, ...models) => writeRosterEntry(provider, { hydratedAt: Date.now(), source: null, models: models.map((model) => ({ provider, model })) }, env);
  cached("claude", "claude-sonnet-5", "claude-opus-5");
  cached("codex", "gpt-6-luna", "gpt-6.2-sol");
  cached("cursor", "grok-4.7-low", "grok-4.7-high");
  const lines = [];
  try {
    equal(await cmdModels([], { cfg: { ...CFG, grading: { enabled: false } }, env, registry, fetchImpl: async () => ({ ok: true }), write: (l) => lines.push(l) }), 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  const mult = (model) => (lines.find((l) => l.includes(model)) || "").match(/(\d+\.\dx)\s*$/)?.[1];
  equal(mult("claude-opus-5"), "2.5x", lines.join("\n"));
  equal(mult("gpt-6.2-sol"), "10.0x", lines.join("\n"));
  equal(mult("grok-4.7-high"), "4.0x", lines.join("\n"));
});

// composer-2.5 is seatable but absent from the pool's token record until it is
// used; it still gets its own, unmeasured, row so the roster and the table agree.
test("swarm cost: a seatable Cursor model with no pool reading has an unmeasured row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seat-cost-cost-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  try {
    writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { cursor: { enabled: true, allowedRoots: [dir] } } }));
    // Every card is inside its failed-refresh back-off, so `swarm cost` stays offline.
    const failedAt = new Date().toISOString();
    writeFileSync(join(home, "rate-cards.json"), JSON.stringify({ ollama: { lastFailedAt: failedAt }, claude: { lastFailedAt: failedAt }, codex: { lastFailedAt: failedAt } }));
    writeFileSync(join(home, "usage-history.jsonl"), CURSOR_HISTORY.map((s) => JSON.stringify(s)).join("\n") + "\n");
    writeRosterEntry("cursor", { hydratedAt: Date.now(), source: null, models: ["composer-2.5", "grok-4.7-low", "grok-4.7-high"].map((model) => ({ provider: "cursor", model })) }, { SWARM_HOME: home });
    const r = await runCliInProcess(["cost"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const composer = r.stdout.split("\n").find((l) => l.includes("composer-2.5"));
    ok(composer, `composer-2.5 has no row:\n${r.stdout}`);
    ok(/unmeasured/.test(composer) && !/\dx/.test(composer), `never a number for an unmeasured model: ${composer}`);
    ok(/grok-4\.7-high[^\n]*4\.0x/.test(r.stdout), "rows it already printed are unchanged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("swarm cost: a seatable Cursor model with no snapshots still has an unmeasured row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seat-cost-cost-empty-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  try {
    writeFileSync(join(home, "config.json"), JSON.stringify({ providers: { cursor: { enabled: true, allowedRoots: [dir] } } }));
    const failedAt = new Date().toISOString();
    writeFileSync(join(home, "rate-cards.json"), JSON.stringify({ ollama: { lastFailedAt: failedAt }, claude: { lastFailedAt: failedAt }, codex: { lastFailedAt: failedAt } }));
    writeRosterEntry("cursor", {
      hydratedAt: Date.now(), source: null,
      models: ["composer-2.5", "grok-4.7-low"].map((model) => ({ provider: "cursor", model })),
    }, { SWARM_HOME: home });
    const r = await runCliInProcess(["cost"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    ok(/no Cursor usage history yet/.test(r.stdout), r.stdout);
    const composer = r.stdout.split("\n").find((l) => l.includes("composer-2.5"));
    ok(composer, `composer-2.5 has no row:\n${r.stdout}`);
    ok(/unmeasured/.test(composer), composer);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
