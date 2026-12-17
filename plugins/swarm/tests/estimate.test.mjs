import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual, match } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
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

test("loadCorpus reads a run held under both roots once, and still reads the other root's own runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-est-roots-"));
  try {
    const live = join(dir, "output");
    const legacy = join(dir, "runs");
    const same = [{ id: "a", state: "ok", model: "haiku", tokens: tok(100) }];
    // During the cutover one run can sit under both roots. The corpus promises no
    // duplicate rows, so the same run is read once — and a run only the legacy root
    // holds still contributes.
    seedRun(live, "proj", "plan-1", same);
    seedRun(legacy, "proj", "plan-1", same);
    seedRun(legacy, "proj", "plan-2", [{ id: "b", state: "ok", model: "haiku", tokens: tok(300) }]);
    const corpus = loadCorpus([live, legacy]);
    deepEqual(corpus.tokens.get("haiku").sort((x, y) => x - y), [100, 300]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCorpus excludes a divergent two-root run and reports it, never reading the first root only", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-est-divergent-"));
  try {
    const live = join(dir, "output");
    const legacy = join(dir, "runs");
    seedRun(live, "proj", "plan-1", [{ id: "a", state: "ok", model: "haiku", tokens: tok(100) }]);
    seedRun(legacy, "proj", "plan-1", [{ id: "a", state: "ok", model: "haiku", tokens: tok(900) }]);
    const corpus = loadCorpus([live, legacy]);
    equal(corpus.tokens.get("haiku"), undefined, "neither history may be silently counted");
    equal(corpus.excluded.length, 1);
    deepEqual(corpus.excluded[0].roots, [live, legacy]);
    // The estimate names the exclusion instead of dropping one history quietly.
    const est = estimateRun([{ id: "x", model: "haiku" }], null, corpus);
    ok(est, "an ambiguous sample is still reported");
    match(formatEstimate(est), /ambiguous two-root sample/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("estimateRun keeps the unknown models when an exclusion is the only corpus result", () => {
  // A divergent two-root pair leaves no counted sample. The manifest's models still have
  // no history, and the operator must see BOTH reasons there is no number.
  const corpus = { tokens: new Map(), costUsd: new Map(), ratio: new Map(), excluded: [{ project: "p", run: "r", roots: ["/live", "/legacy"] }] };
  const est = estimateRun([{ id: "a", model: "haiku" }, { id: "b", model: "haiku" }], undefined, corpus);
  ok(est, "the exclusion is reported rather than nulled");
  deepEqual(est.unknown, [{ model: "haiku", leaves: 2 }], "the computed no-history reason survives the excluded-only branch");
  const line = formatEstimate(est);
  match(line, /no history for: haiku — 2 leaves uncounted/);
  match(line, /1 ambiguous two-root sample excluded/);
});

test("loadCorpus peaks at one summary, not the whole history's bytes", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-est-mem-"));
  const live = join(dir, "output");
  const legacy = join(dir, "runs");
  const PAD = "x".repeat(150_000);
  const runCount = 80;
  try {
    for (let i = 0; i < runCount; i++) {
      const d = join(i % 2 ? live : legacy, "proj", `plan-${i}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "summary.json"), JSON.stringify({
        pad: PAD,
        tasks: [{ id: "a", state: "ok", model: "haiku", tokens: { input: 100, output: 0, cacheCreation: 0, cacheRead: 0 } }],
      }));
    }
    // The child measures PEAK RSS across the walk: a corpus that holds every text and
    // parsed summary until the walk ends peaks near the whole history's bytes.
    const lib = new URL("../src/estimate.mjs", import.meta.url).href;
    const script = `
      import { loadCorpus } from ${JSON.stringify(lib)};
      const before = process.resourceUsage().maxRSS;
      const corpus = loadCorpus(process.argv.slice(1));
      const after = process.resourceUsage().maxRSS;
      process.stdout.write(JSON.stringify({ deltaKb: after - before, samples: corpus.tokens.get("haiku")?.length ?? 0 }));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, live, legacy], { encoding: "utf8" });
    equal(child.status, 0, child.stderr);
    const measured = JSON.parse(child.stdout);
    equal(measured.samples, runCount, "every run is still counted");
    ok(measured.deltaKb < 8_192,
      `peak growth ${measured.deltaKb} KB must follow one summary, not ${runCount * 150} KB of history`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadCorpus drops costUsd from non-Claude (:cloud) rows — subscription dollars are fabricated, tokens are still real", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-est-"));
  try {
    seedRun(root, "proj", "run-1", [
      // a :cloud leaf's costUsd is the CLI's own price table applied to tokens —
      // there is no token->$ mapping for a subscription/GPU provider, so it is fiction
      { id: "cloud", state: "ok", model: "glm-5.2:cloud", tokens: tok(500), costUsd: 108.89 },
      { id: "claude", state: "ok", model: "haiku", tokens: tok(300), costUsd: 0.5 },
    ]);
    const corpus = loadCorpus(root);
    deepEqual(corpus.tokens.get("glm-5.2:cloud"), [500]);   // tokens are real for every model
    equal(corpus.costUsd.get("glm-5.2:cloud"), undefined);  // fabricated dollars never enter the corpus
    deepEqual(corpus.costUsd.get("haiku"), [0.5]);          // a real Claude-billed row's cost is kept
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

test("loadCorpus: rows without inputBytes feed the flat median only, never the ratio", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-est-old-rows-"));
  try {
    seedRun(root, "p", "r-1", [
      { id: "a", state: "ok", model: "haiku", tokens: tok(100) },
      { id: "b", state: "ok", model: "haiku", tokens: tok(200) },
      { id: "sized", state: "ok", model: "haiku", tokens: tok(300), inputBytes: 100 },
    ]);
    const corpus = loadCorpus(root);
    deepEqual(corpus.tokens.get("haiku").sort((x, y) => x - y), [100, 200, 300]);
    deepEqual(corpus.ratio.get("haiku"), [3], "only the sized row contributes a ratio sample");
    // One ratio sample is under MIN_RATIO_SAMPLES, so the leaf keeps the flat median.
    const est = estimateRun([{ id: "x", model: "haiku", prompt: "p", cwd: root }], null, corpus);
    equal(est.tokens, 200);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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

const corpusOf = (tokens = {}, costUsd = {}, ratio = {}) => ({
  tokens: new Map(Object.entries(tokens)),
  costUsd: new Map(Object.entries(costUsd)),
  ratio: new Map(Object.entries(ratio)),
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

// ── input-size pricing ────────────────────────────────────────────────────────

const sizedLeaf = (dir, file, over = {}) => ({
  id: "leaf", model: "haiku", prompt: "do leaf", cwd: dir, mustRead: [file], ...over,
});

test("estimateRun: a smaller mustRead prices below a larger one when the model has ratio history", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-est-input-"));
  try {
    writeFileSync(join(dir, "big.txt"), "x".repeat(10_000));
    writeFileSync(join(dir, "small.txt"), "x".repeat(1_000));
    const corpus = corpusOf({ haiku: [8000] }, {}, { haiku: [2, 2, 2] });
    const prompt = Buffer.byteLength("do leaf");
    const big = estimateRun([sizedLeaf(dir, "big.txt")], null, corpus);
    const small = estimateRun([sizedLeaf(dir, "small.txt")], null, corpus);
    equal(big.tokens, (prompt + 10_000) * 2);
    equal(small.tokens, (prompt + 1_000) * 2);
    ok(small.tokens < big.tokens, "same leaf shape, smaller input, smaller estimate");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("estimateRun: the ratio is provider-separated for the same model id", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-est-ratio-provider-"));
  try {
    writeFileSync(join(dir, "read.txt"), "x".repeat(2_000));
    const ollamaKey = JSON.stringify(["ollama", "same-model"]);
    const codexKey = JSON.stringify(["codex", "same-model"]);
    const corpus = corpusOf(
      { [ollamaKey]: [500], [codexKey]: [500] },
      {},
      { [ollamaKey]: [1, 1, 1], [codexKey]: [4, 4, 4] },
    );
    const identity = (provider) => ({ id: provider, provider, model: "same-model", prompt: "p", cwd: dir, mustRead: ["read.txt"] });
    const bytes = Buffer.byteLength("p") + 2_000;
    const est = estimateRun([identity("ollama"), identity("codex")], null, corpus);
    equal(est.tokens, bytes * 1 + bytes * 4, "each provider prices from its own ratio samples");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("estimateRun: under 3 ratio samples or a partial read stays flat, and flatLeaves counts them", () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-est-flat-"));
  try {
    writeFileSync(join(dir, "read.txt"), "x".repeat(3_000));
    const corpus = corpusOf(
      { haiku: [1000], sonnet: [2000] },
      {},
      { haiku: [2, 2], sonnet: [5, 5, 5] },
    );
    const tasks = [
      { id: "warm", model: "haiku", prompt: "p", cwd: dir, mustRead: ["read.txt"] },
      { id: "sized", model: "sonnet", prompt: "p", cwd: dir, mustRead: ["read.txt"] },
      { id: "partial", model: "sonnet", prompt: "p", cwd: dir, mustRead: ["{{resultPath:x}}"] },
    ];
    const est = estimateRun(tasks, null, corpus);
    equal(est.flatLeaves, 2, "the under-warm model and the partial read are flat-priced");
    equal(est.tokens, 1000 + (Buffer.byteLength("p") + 3_000) * 5 + 2000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── projectRun ────────────────────────────────────────────────────────────────

test("projectRun: null under 2 completed; linear projection over the rest", () => {
  equal(projectRun({ spent: 500, completed: 1, remaining: 9 }), null);
  equal(projectRun({ spent: 600, completed: 2, remaining: 8 }), 600 + 300 * 8);
  equal(projectRun({ spent: 600, completed: 3, remaining: 0 }), 600);
});

// ── formatEstimate ────────────────────────────────────────────────────────────

test("formatEstimate: tokens only, tokens+usd, partial with unknown list, and the cold-start line", () => {
  equal(
    formatEstimate({ tokens: 1_250_000, counted: [{ model: "haiku", leaves: 5, perLeaf: 250000 }], unknown: [] }),
    "estimated ~1.25M tokens",
  );
  equal(
    formatEstimate({ tokens: 1_250_000, usd: 4.2, counted: [{ model: "haiku", leaves: 5, perLeaf: 250000 }], unknown: [] }),
    "estimated ~1.25M tokens · ~$4.20",
  );
  equal(
    formatEstimate({ tokens: 800_000, counted: [{ model: "haiku", leaves: 4, perLeaf: 200000 }], unknown: [{ model: "glm-5.2:cloud", leaves: 12 }] }),
    "estimated ~800k tokens (no history for: glm-5.2:cloud — 12 leaves uncounted)",
  );
  equal(formatEstimate(null), "estimate: none (no run history yet)");
});

test("formatEstimate: the flat-median caveat appears only when flat-priced leaves were counted", () => {
  const base = { tokens: 1000, counted: [{ model: "haiku", leaves: 3, perLeaf: 300 }], unknown: [] };
  equal(formatEstimate({ ...base, flatLeaves: 0 }), "estimated ~1k tokens");
  equal(
    formatEstimate({ ...base, flatLeaves: 2 }),
    "estimated ~1k tokens · 2 leaves at flat per-leaf median — input size not reflected",
  );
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
