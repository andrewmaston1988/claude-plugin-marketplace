import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { median, loadCorpus, estimateRun, projectRun, formatEstimate, leafCounts } from "../src/estimate.mjs";
import { createProviderRegistry } from "../src/providers.mjs";

// Estimates are consent infrastructure: worst-case leaf counts × historical
// per-model medians, labelled ~, never a guess on cold start.

const tok = (n) => ({ input: n, output: 0, cacheCreation: 0, cacheRead: 999999 }); // cacheRead must not count

function seedRun(root, cwdDir, runDir, tasks) {
  const dir = join(root, cwdDir, runDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "summary.json"), JSON.stringify({ tasks }));
  return dir;
}

// ── median ────────────────────────────────────────────────────────────────────

test("median: odd, even, single", () => {
  equal(median([3, 1, 2]), 2);
  equal(median([1, 2, 3, 4]), 2.5);
  equal(median([7]), 7);
});

// ── loadCorpus ────────────────────────────────────────────────────────────────

test("loadCorpus walks runsRoot/*/*/summary.json and collects per-model samples", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-est-"));
  try {
    seedRun(root, "proj-a", "plan-1", [
      { id: "a", state: "ok", model: "haiku", tokens: tok(100) },
      { id: "b", state: "ok", model: "haiku", tokens: tok(300), costUsd: 0.5 },
      { id: "c", state: "ok", model: "glm-5.2:cloud", tokens: tok(50) },
    ]);
    seedRun(root, "proj-b", "plan-2", [
      { id: "d", state: "ok", model: "haiku", tokens: tok(200) },
    ]);
    const corpus = loadCorpus(root);
    deepEqual(corpus.tokens.get("haiku").sort((x, y) => x - y), [100, 200, 300]);
    deepEqual(corpus.tokens.get("glm-5.2:cloud"), [50]);
    deepEqual(corpus.costUsd.get("haiku"), [0.5]);
    equal(corpus.costUsd.get("glm-5.2:cloud"), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadCorpus drops costUsd from non-Claude (:cloud) rows — subscription dollars are fabricated, tokens are still real", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-est-"));
  try {
    seedRun(root, "proj", "run-1", [
      // a :cloud leaf's costUsd is the CLI's own price table applied to tokens —
      // there is no token->$ mapping for a subscription/GPU provider, so it is fiction
      { id: "cloud", state: "ok", model: "glm-5.2:cloud", tokens: tok(500), costUsd: 108.89 },
      { id: "anthropic", state: "ok", model: "haiku", tokens: tok(300), costUsd: 0.5 },
    ]);
    const corpus = loadCorpus(root);
    deepEqual(corpus.tokens.get("glm-5.2:cloud"), [500]);   // tokens are real for every model
    equal(corpus.costUsd.get("glm-5.2:cloud"), undefined);  // fabricated dollars never enter the corpus
    deepEqual(corpus.costUsd.get("haiku"), [0.5]);          // a real Anthropic-billed row's cost is kept
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Claude row that RECORDS its provider still feeds the usd corpus", () => {
  // RED (re-add `&& !row.provider`): the corpus comes back empty. Every task a normalised
  // manifest writes carries an explicit provider, so that clause excluded every real row and
  // the offer gate's dollar figure went permanently dark. The older tests missed it because
  // they all seed provider-less rows.
  const root = mkdtempSync(join(tmpdir(), "swarm-est-claude-provider-"));
  try {
    seedRun(root, "project", "run-1", [
      { id: "a", state: "ok", provider: "claude", model: "haiku", tokens: tok(100), costUsd: 0.5 },
    ]);
    const corpus = loadCorpus(root);
    deepEqual([...corpus.costUsd.values()], [[0.5]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadCorpus keeps a non-Claude row's costUsd when its provider declares billsInUsd", () => {
  // RED (the hardcoded `identity.provider === "claude"`): acme bills real USD,
  // but the branch knows only the one name and drops the row's cost.
  const registry = createProviderRegistry([
    { id: "acme", runnerId: "acme", enabled: () => true, validateTask: () => [], capabilities: { billsInUsd: () => true } },
  ]);
  const root = mkdtempSync(join(tmpdir(), "swarm-est-bills-"));
  try {
    seedRun(root, "project", "run-1", [
      { id: "a", state: "ok", provider: "acme", model: "acme-big", tokens: tok(100), costUsd: 0.25 },
    ]);
    const corpus = loadCorpus(root, { providerRegistry: registry });
    deepEqual([...corpus.costUsd.values()], [[0.25]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("estimate corpus separates the same model id by provider", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-est-provider-"));
  try {
    seedRun(root, "project", "run-1", [
      { id: "ollama", state: "ok", provider: "ollama", model: "same-model", tokens: tok(100) },
      { id: "codex", state: "ok", provider: "codex", model: "same-model", tokens: tok(300) },
    ]);
    const corpus = loadCorpus(root);
    equal(corpus.tokens.get(JSON.stringify(["ollama", "same-model"]))[0], 100);
    equal(corpus.tokens.get(JSON.stringify(["codex", "same-model"]))[0], 300);
    const est = estimateRun([
      { id: "o", provider: "ollama", model: "same-model" },
      { id: "c", provider: "codex", model: "same-model" },
    ], null, corpus);
    equal(est.tokens, 400, "the two provider-qualified histories must both contribute");
    equal(est.counted.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("estimateRun omits usd for an all-:cloud manifest — no fabricated dollars on the consent surface", () => {
  // post-filter, a :cloud corpus has token samples but no costUsd samples
  const corpus = { tokens: new Map([["glm-5.2:cloud", [1000, 1200]]]), costUsd: new Map() };
  const est = estimateRun([{ id: "a", model: "glm-5.2:cloud" }], null, corpus);
  ok(est, "tokens are still estimated");
  equal(est.usd, undefined, "no $ line when the only models are subscription :cloud");
});

test("loadCorpus skips non-ok rows, compute rows, rows without model or tokens, corrupt files, and a missing root", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-est-"));
  try {
    seedRun(root, "p", "r-1", [
      { id: "bad", state: "failed", model: "haiku", tokens: tok(100) },
      { id: "comp", state: "ok", model: "compute", tokens: tok(100) },
      { id: "old", state: "ok", tokens: tok(100) },            // pre-D1 summary row: no model
      { id: "none", state: "ok", model: "haiku" },              // no tokens
      { id: "good", state: "ok", model: "haiku", tokens: tok(42) },
    ]);
    const corruptDir = join(root, "p", "r-2");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "summary.json"), "{not json");
    const corpus = loadCorpus(root);
    deepEqual(corpus.tokens.get("haiku"), [42]);
    const empty = loadCorpus(join(root, "does-not-exist"));
    equal(empty.tokens.size, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── estimateRun ───────────────────────────────────────────────────────────────

const corpusOf = (tokens = {}, costUsd = {}) => ({
  tokens: new Map(Object.entries(tokens)),
  costUsd: new Map(Object.entries(costUsd)),
});

test("estimateRun: plain leaves ×1, forEach ×maxItems, compute ×0, digest +1; median × count per model", () => {
  const tasks = [
    { id: "scan", model: "haiku" },
    { id: "dedupe", model: "compute", compute: "length(deps['scan'])" },
    { id: "fix", model: "haiku", forEach: { from: "dedupe", path: "", maxItems: 3 } },
  ];
  const est = estimateRun(tasks, { model: "haiku" }, corpusOf({ haiku: [100, 200, 300] }));
  // 1 (scan) + 3 (fix clones) + 1 (digest) = 5 leaves × median 200
  equal(est.tokens, 1000);
  deepEqual(est.counted, [{ model: "haiku", leaves: 5, perLeaf: 200 }]);
  deepEqual(est.unknown, []);
  equal(est.usd, undefined);
});

test("estimateRun: models without history land in unknown; tokens still estimated for the rest", () => {
  const tasks = [
    { id: "a", model: "haiku" },
    { id: "b", model: "glm-5.2:cloud", forEach: { from: "a", path: "", maxItems: 12 } },
  ];
  const est = estimateRun(tasks, undefined, corpusOf({ haiku: [500] }));
  equal(est.tokens, 500);
  deepEqual(est.unknown, [{ model: "glm-5.2:cloud", leaves: 12 }]);
});

test("estimateRun: usd only when every counted model has cost samples and nothing is unknown", () => {
  const tasks = [{ id: "a", model: "haiku" }, { id: "b", model: "sonnet" }];
  const full = estimateRun(tasks, undefined,
    corpusOf({ haiku: [100], sonnet: [200] }, { haiku: [0.1, 0.3], sonnet: [1] }));
  equal(full.usd, 0.2 + 1);
  const partialCost = estimateRun(tasks, undefined,
    corpusOf({ haiku: [100], sonnet: [200] }, { haiku: [0.1] }));
  equal(partialCost.usd, undefined);
  const withUnknown = estimateRun([...tasks, { id: "c", model: "kimi:cloud" }], undefined,
    corpusOf({ haiku: [100], sonnet: [200] }, { haiku: [0.1], sonnet: [1] }));
  equal(withUnknown.usd, undefined);
});

test("estimateRun: cold start (no counted model has history) returns null", () => {
  equal(estimateRun([{ id: "a", model: "haiku" }], undefined, corpusOf()), null);
});

// ── projectRun ────────────────────────────────────────────────────────────────

test("projectRun: null under 2 completed; linear projection over the rest", () => {
  equal(projectRun({ spent: 500, completed: 1, remaining: 9 }), null);
  equal(projectRun({ spent: 600, completed: 2, remaining: 8 }), 600 + 300 * 8);
  equal(projectRun({ spent: 600, completed: 3, remaining: 0 }), 600);
});

// ── formatEstimate ────────────────────────────────────────────────────────────

test("formatEstimate: tokens only, tokens+usd, partial with unknown list, and the cold-start line", () => {
  const caveat = " · flat per-leaf median — does not reflect input size";
  equal(
    formatEstimate({ tokens: 1_250_000, counted: [{ model: "haiku", leaves: 5, perLeaf: 250000 }], unknown: [] }),
    `estimated ~1.25M tokens${caveat}`,
  );
  equal(
    formatEstimate({ tokens: 1_250_000, usd: 4.2, counted: [{ model: "haiku", leaves: 5, perLeaf: 250000 }], unknown: [] }),
    `estimated ~1.25M tokens · ~$4.20${caveat}`,
  );
  equal(
    formatEstimate({ tokens: 800_000, counted: [{ model: "haiku", leaves: 4, perLeaf: 200000 }], unknown: [{ model: "glm-5.2:cloud", leaves: 12 }] }),
    `estimated ~800k tokens (no history for: glm-5.2:cloud — 12 leaves uncounted)${caveat}`,
  );
  equal(formatEstimate(null), "estimate: none (no run history yet)");
});

test("formatEstimate: the figure says plainly that it does not reflect input size", () => {
  // RED (the bare per-leaf median line): history records token totals, not each
  // leaf's prompt/mustRead size, so a delta review prices the same as the full
  // first round. The line must not let that unchanged number read as "smaller".
  const line = formatEstimate({ tokens: 1_080_000, counted: [{ model: "haiku", leaves: 6, perLeaf: 180000 }], unknown: [] });
  ok(line.includes("does not reflect input size"), line);
  // No figure on a cold start, so no caveat to qualify.
  equal(formatEstimate(null), "estimate: none (no run history yet)");
});

test("estimateRun: manifest nodes count child leaves × maxItems per model; child computes count zero", () => {
  const tasks = [
    { id: "seed", model: "haiku" },
    {
      id: "audit", model: "manifest",
      forEach: { from: "seed", path: "", maxItems: 3 },
      childPlan: { tasks: [
        { id: "scan", model: "glm-5.2:cloud" },
        { id: "dedupe", model: "compute", compute: "length(deps['scan'])" },
        { id: "sum", model: "haiku" },
      ] },
    },
  ];
  const est = estimateRun(tasks, undefined, corpusOf({ haiku: [100], "glm-5.2:cloud": [200] }));
  equal(est.tokens, 100 + 3 * 200 + 3 * 100); // seed + 3×scan + 3×sum
});

test("agentless nodes are counted the same whether they carry the key or only the sentinel", () => {
  // estimate.mjs and the scheduler's cost projection each asked this question
  // their own way: one tested key-or-sentinel, the other key-only. A hand-built
  // plan (runPlan takes one directly) with model:"compute" and no compute key
  // was skipped by one and counted as a real leaf by the other.
  const withKey = [{ id: "a", model: "haiku" }, { id: "c", compute: "x", model: "compute" }];
  const sentinelOnly = [{ id: "a", model: "haiku" }, { id: "c", model: "compute" }];
  const keyOnly = [{ id: "a", model: "haiku" }, { id: "c", compute: "x" }];
  for (const [label, tasks] of [["key+sentinel", withKey], ["sentinel only", sentinelOnly], ["key only", keyOnly]]) {
    const counts = leafCounts(tasks, null);
    equal(counts.get("haiku"), 1, `${label}: the real leaf counts`);
    equal(counts.get("compute"), undefined, `${label}: the agentless node must never be counted`);
  }

  const ints = [{ id: "a", model: "haiku" }, { id: "j", integrate: { into: "f", from: ["a"] } }];
  equal(leafCounts(ints, null).get("integrate"), undefined, "integrate is agentless too");
});
