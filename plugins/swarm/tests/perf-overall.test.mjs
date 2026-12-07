// `swarm perf` through the real CLI: the needs-grades block, its order, its
// grading gate, its immunity to filters, the ranked table below it, and how the
// two views print the infra tally.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, deepEqual } from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCliInProcess } from "./helpers/cli.mjs";
import { gateHome, tmp } from "./helpers/cli-fixture.mjs";
import { snap, seg } from "./helpers/cost-snapshots.mjs";
import { ASPECTS } from "../src/aspects.mjs";

const HEADING = "seat one of these on a bounded leaf in your next run — they cannot rank until graded";

const row = (leaf, model, score, domain = "node") => JSON.stringify({
  resultsDir: `C:/runs/${leaf}`, leaf, model, domain, outcome: "completed",
  grades: { adherence: score, handoff: score, truthfulness: score, depth: score },
  note: "", assessedBy: { session: "s1", date: "2026-09-10" },
});
const rowsFor = (model, count, score, domain) => Array.from({ length: count }, (_, i) => row(`${model}-${i}`, model, score, domain));

// glm-5.1 (#1) and kimi-k2 (#2) are graded elders; their successors are young or
// absent; solo has no predecessor; deep is past the canon and needs nothing.
function world({ enabled = true, cache = true } = {}) {
  const dir = tmp();
  const home = gateHome(join(dir, "home"), { grading: { enabled } });
  writeFileSync(join(home, "model-scores.jsonl"), [
    ...rowsFor("glm-5.1:cloud", 6, 9),
    ...rowsFor("glm-5.2:cloud", 2, 8),
    ...rowsFor("kimi-k2:cloud", 6, 7),
    ...rowsFor("solo:cloud", 4, 6),
    ...rowsFor("deep:cloud", 20, 5),
  ].join("\n") + "\n");
  if (cache) {
    writeFileSync(join(home, "models-cache.json"), JSON.stringify({
      updated: "2026-09-10T00:00:00Z",
      models: ["glm-5.1:cloud", "glm-5.2:cloud", "kimi-k2:cloud", "kimi-k3:cloud", "fresh:cloud", "solo:cloud", "deep:cloud"]
        .map((model) => ({ provider: "ollama", model })),
    }));
  }
  return { dir, home };
}

// A leaf the provider, not the model, ended: no grades, per the outcome→grades rule.
const infraRow = (leaf, model = "glm-5.2:cloud", outcome = "quota") => JSON.stringify({
  resultsDir: `C:/runs/${leaf}`, leaf, model, domain: "node", outcome,
  note: "the provider ran dry", assessedBy: { session: "s1" },
});
const store = (home, lines) => writeFileSync(join(home, "model-scores.jsonl"), lines.join("\n") + "\n");

const perf = async (w, extra = []) => runCliInProcess(["perf", "--overall", ...extra], { cwd: w.dir, env: { SWARM_HOME: w.home } });
const perfBare = async (w, extra = []) => runCliInProcess(["perf", ...extra], { cwd: w.dir, env: { SWARM_HOME: w.home } });
const perfAspects = async (w) => runCliInProcess(["perf", "--aspects"], { cwd: w.dir, env: { SWARM_HOME: w.home } });
const split = (stdout) => {
  const at = stdout.indexOf(HEADING);
  const tableAt = stdout.indexOf("overall  ");
  const lines = stdout.slice(Math.max(at, 0)).split("\n").map((l) => l.trimEnd());
  return { block: at < 0 ? "" : lines.slice(0, lines.indexOf("")).join("\n"), table: stdout.slice(tableAt) };
};

// ── the default view: bare `perf` is the ranked table, --aspects is the old one ─

test("perf: bare perf prints the ranked table, byte-identical to perf --overall", async () => {
  const w = world();
  try {
    const bare = await perfBare(w);
    const overall = await perf(w);
    equal(bare.status, 0, bare.stderr);
    equal(overall.status, 0, overall.stderr);
    ok(bare.stdout.includes("overall = mean of the four universal weighted scores"), bare.stdout);
    equal(bare.stdout, overall.stdout, "--overall is an alias of the default");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --aspects: prints every aspect table (the old bare perf output)", async () => {
  const w = world();
  try {
    const r = await perfAspects(w);
    equal(r.status, 0, r.stderr);
    for (const aspect of ASPECTS) {
      ok(new RegExp(`^${aspect}(\\s|\\(|$)`, "m").test(r.stdout), `${aspect} table missing:\n${r.stdout}`);
    }
    ok(!r.stdout.includes("overall = mean of the four universal weighted scores"), r.stdout);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

const taskRow = (leaf, model, score, task) => JSON.stringify({
  resultsDir: `C:/runs/${leaf}`, leaf, model, domain: "node", ...(task ? { task } : {}), outcome: "completed",
  grades: { adherence: score, handoff: score, truthfulness: score, depth: score },
  note: "", assessedBy: { session: "s1", date: "2026-09-10" },
});

test("perf --task: ranks only rows carrying that task, and the filters header names it", async () => {
  const dir = tmp();
  try {
    const home = gateHome(join(dir, "home"), { grading: { enabled: false } });
    store(home, [
      ...Array.from({ length: 6 }, (_, i) => taskRow(`rev-${i}`, "reviewer:cloud", 9, "review")),
      ...Array.from({ length: 6 }, (_, i) => taskRow(`impl-${i}`, "impl:cloud", 5, "implementation")),
      ...Array.from({ length: 6 }, (_, i) => taskRow(`none-${i}`, "untagged:cloud", 8)),
    ]);
    const r = await perfBare({ dir, home }, ["--task", "review"]);
    equal(r.status, 0, r.stderr);
    ok(r.stdout.includes("filters: task=review"), r.stdout);
    ok(/^\s+reviewer:cloud\s/m.test(r.stdout), r.stdout);
    ok(!/^\s+impl:cloud\s/m.test(r.stdout), `another task's model must not rank:\n${r.stdout}`);
    ok(!/^\s+untagged:cloud\s/m.test(r.stdout), `a row with no task never matches --task:\n${r.stdout}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("perf --overall: the needs-grades block leads, sorted by the elder's standing, chipped, under the seating instruction", async () => {
  const w = world();
  try {
    const r = await perf(w);
    equal(r.status, 0, r.stderr);
    const { block } = split(r.stdout);
    ok(block, r.stdout);
    const order = [...block.matchAll(/^\s+([a-z0-9.\-]+:cloud)\s/gm)].map((m) => m[1]);
    deepEqual(order, ["glm-5.2:cloud", "kimi-k3:cloud", "fresh:cloud", "solo:cloud"], block);
    ok(block.includes("glm-5.2:cloud  n=2  needs grades — newer generation of glm-5.1:cloud"), block);
    ok(block.includes("kimi-k3:cloud  n=0  needs grades — newer generation of kimi-k2:cloud"), block);
    ok(block.includes("fresh:cloud  needs grades, n=0"), block);
    ok(block.includes("solo:cloud  needs grades, n=4"), block);
    ok(!block.includes("deep:cloud") && !block.includes("glm-5.1:cloud  n="), "past the canon, or an elder, is not asked to be seated");
    ok(r.stdout.indexOf(HEADING) < r.stdout.indexOf("overall  "), "above the ranked table");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// ── the infra tally: an outcomes-only row, and one footer line ───────────────

// An infra-only model has no cell to hang off, so before this row existed it was
// simply absent from the ranking — the one place the store is read for seats.
test("perf --overall: a model whose every row is an infra outcome still gets a row, flagged and tallied", async () => {
  const dir = tmp();
  try {
    const home = gateHome(join(dir, "home"));
    store(home, [infraRow("q1")]);
    const r = await perf({ dir, home });
    equal(r.status, 0, r.stderr);
    const line = split(r.stdout).table.split("\n").find((l) => /^\s+glm-5\.2:cloud\s/.test(l));
    ok(line, `the infra-only model is missing from the table:\n${r.stdout}`);
    ok(line.includes("[no grades — outcomes only]"), line);
    ok(line.includes("infra 1"), line);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The per-aspect view is eleven tables wide: a tally riding every row a model
// appears in repeats one fact eleven times and buries the row's own outcomes.
test("perf: the infra tally is printed once under the aspect tables, never on a row", async () => {
  const dir = tmp();
  try {
    const home = gateHome(join(dir, "home"));
    store(home, [...rowsFor("glm-5.2:cloud", 2, 8), infraRow("q1"), infraRow("q2")]);
    const r = await perfAspects({ dir, home });
    equal(r.status, 0, r.stderr);
    ok(r.stdout.includes("infra outcomes (not graded): glm-5.2:cloud 2"), r.stdout);
    equal((r.stdout.match(/infra \d/g) || []).length, 0, `the tally must not ride every aspect row:\n${r.stdout}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("perf: a model whose only rows are infra outcomes is still named exactly once, with its count", async () => {
  const dir = tmp();
  try {
    const home = gateHome(join(dir, "home"));
    store(home, [infraRow("q1")]);
    const r = await perfAspects({ dir, home });
    equal(r.status, 0, r.stderr);
    equal((r.stdout.match(/glm-5\.2:cloud/g) || []).length, 1, `named once, on the tally line:\n${r.stdout}`);
    ok(r.stdout.includes("infra outcomes (not graded): glm-5.2:cloud 1"), r.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("perf --overall: a block model is not also listed in the ranked table; elder rows say what replaced them", async () => {
  const w = world();
  try {
    const { table } = split((await perf(w)).stdout);
    ok(!/^\s+glm-5\.2:cloud\s/m.test(table) && !/^\s+solo:cloud\s/m.test(table), table);
    ok(!table.includes("[no grades — outcomes only]"), table);
    ok(/^\s+glm-5\.1:cloud\s.*\[superseded by glm-5\.2:cloud\]/m.test(table), table);
    ok(/^\s+kimi-k2:cloud\s.*\[superseded by kimi-k3:cloud\]/m.test(table), table);
    ok(/^\s+deep:cloud\s/m.test(table) && !/^\s+deep:cloud\s.*superseded/m.test(table), table);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --overall: grading off prints no block and leaves the table as it was", async () => {
  const w = world({ enabled: false });
  try {
    const r = await perf(w);
    equal(r.status, 0, r.stderr);
    ok(!r.stdout.includes(HEADING) && !r.stdout.includes("needs grades"), r.stdout);
    ok(/^\s+glm-5\.2:cloud\s/m.test(r.stdout), "the table still lists every graded model");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --overall: no models cache means no roster to name, so no block", async () => {
  const w = world({ cache: false });
  try {
    const r = await perf(w);
    equal(r.status, 0, r.stderr);
    ok(!r.stdout.includes(HEADING), r.stdout);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --overall: --domain and --model never relabel a well-graded model as needing grades", async () => {
  const w = world();
  try {
    const plain = split((await perf(w)).stdout).block;
    ok(plain.includes("glm-5.2:cloud"), "the unfiltered block exists to compare against");
    for (const extra of [["--domain", "other"], ["--model", "deep:cloud"], ["--domain", "node", "--model", "glm-5.1:cloud"]]) {
      const r = await perf(w, extra);
      equal(r.status, 0, r.stderr);
      equal(split(r.stdout).block, plain, extra.join(" "));
      ok(!split(r.stdout).block.includes("deep:cloud"), extra.join(" "));
    }
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --overall: --model naming a block model still prints that model's row", async () => {
  const w = world();
  try {
    const r = await perf(w, ["--model", "glm-5.2:cloud"]);
    equal(r.status, 0, r.stderr);
    ok(/^\s+glm-5\.2:cloud\s/m.test(split(r.stdout).table), split(r.stdout).table);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// glm-5.1 (#1, dear) is a frontier elder; kimi-k2 (#2, cheap, within the margin of
// the top) is the best-value one — so kimi-k3 outranks glm-5.2 despite the elder's rank.
test("perf --overall: the successor of a best-value elder sorts ahead of a higher-ranked frontier elder's", async () => {
  const w = world();
  try {
    writeFileSync(join(w.home, "model-scores.jsonl"), [
      ...rowsFor("glm-5.1:cloud", 6, 9),
      ...rowsFor("glm-5.2:cloud", 2, 8),
      ...rowsFor("kimi-k2:cloud", 6, 8.8),
      ...rowsFor("deep:cloud", 20, 5),
    ].join("\n") + "\n");
    writeFileSync(join(w.home, "usage-history.jsonl"), JSON.stringify(snap(1, [
      seg("glm-5.1", 2000, 60), seg("kimi-k2", 2000, 10), seg("deep", 2000, 5),
    ], 50)) + "\n");
    const r = await perf(w);
    equal(r.status, 0, r.stderr);
    const { block } = split(r.stdout);
    deepEqual([...block.matchAll(/^\s+([a-z0-9.\-]+:cloud)\s/gm)].map((m) => m[1]), ["kimi-k3:cloud", "glm-5.2:cloud", "fresh:cloud", "solo:cloud"], block);
    ok(block.includes("kimi-k3:cloud  n=0  needs grades — newer generation of kimi-k2:cloud (#2 overall, best value)"), block);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

// A column's n is not the model's n: one `search` row against a 25-row record
// read as a gap seat ("n=1 on search") until the overall n sat beside it.
test("perf --aspect: a thin column prints the model's overall n beside it", async () => {
  const dir = tmp();
  try {
    const home = gateHome(join(dir, "home"));
    writeFileSync(join(home, "model-scores.jsonl"), [
      ...rowsFor("glm-5.2:cloud", 24, 8),
      JSON.stringify({
        resultsDir: "C:/runs/search-1", leaf: "s1", model: "glm-5.2:cloud", domain: "node", outcome: "completed",
        grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8, search: 9 },
        note: "", assessedBy: { session: "s1", date: "2026-09-10" },
      }),
    ].join("\n") + "\n");
    const r = await runCliInProcess(["perf", "--aspect", "search"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const line = r.stdout.split("\n").find((l) => /^\s+glm-5\.2:cloud\s/.test(l));
    ok(line, r.stdout);
    ok(line.includes("n=  1"), line);
    ok(line.includes("overall n=25"), line);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Supersession hiding: one family, glm-5.1 → glm-5.2,
// with the successor's grade count and capability grades set per case.
function family(successorN, { elderVision = false } = {}) {
  const dir = tmp();
  const home = gateHome(join(dir, "home"), { grading: { enabled: true } });
  const vision = (line) => JSON.stringify({ ...JSON.parse(line), grades: { ...JSON.parse(line).grades, vision: 8 } });
  store(home, [
    ...rowsFor("glm-5.1:cloud", 20, 9).map((l) => (elderVision ? vision(l) : l)),
    ...rowsFor("glm-5.2:cloud", successorN, 8).map((l) => JSON.stringify({ ...JSON.parse(l), ts: "2026-11-30T00:00:00Z" })),
    ...rowsFor("deep:cloud", 20, 5),
  ]);
  writeFileSync(join(home, "models-cache.json"), JSON.stringify({ updated: "2026-09-10T00:00:00Z",
    models: ["glm-5.1:cloud", "glm-5.2:cloud", "deep:cloud"].map((model) => ({ provider: "ollama", model })) }));
  return { dir, home };
}
const lineOf = (stdout, model) => stdout.split("\n").find((l) => l.trim().startsWith(`${model} `)) ?? "";
const runPerf = (w, args) => runCliInProcess(["perf", ...args], { cwd: w.dir, env: { SWARM_HOME: w.home } });

test("perf --overall (guard): a successor with 5–19 grades is held out, so its elder stays, labelled", async () => {
  const w = family(8);
  try {
    const { table } = split((await perf(w)).stdout);
    ok(lineOf(table, "glm-5.1:cloud").includes("[superseded by glm-5.2:cloud]"), table);
    equal(lineOf(table, "glm-5.2:cloud"), "", "the held-out successor is not ranked");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --overall: a shown successor with 20+ grades hides its elder, counted in the footer; --all shows it labelled", async () => {
  const w = family(20);
  try {
    const { table } = split((await perf(w)).stdout);
    equal(lineOf(table, "glm-5.1:cloud"), "", table);
    ok(table.includes("1 superseded hidden — swarm perf --all shows them"), table);
    ok(lineOf(table, "glm-5.2:cloud").includes("2026-11-30"), "last graded prints on the ranked row");
    const shown = split((await perf(w, ["--all"])).stdout).table;
    ok(lineOf(shown, "glm-5.1:cloud").includes("[superseded by glm-5.2:cloud]"), shown);
    ok(!shown.includes("superseded hidden"), "nothing hidden under --all");
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --aspect: an aspect table hides the elder --overall hides, footers it, and --all brings it back", async () => {
  const w = family(20);
  try {
    const out = (await runPerf(w, ["--aspect", "adherence"])).stdout;
    equal(lineOf(out, "glm-5.1:cloud"), "", out);
    ok(out.includes("1 superseded hidden — swarm perf --all shows them"), out);
    ok(lineOf(out, "glm-5.2:cloud").includes("last 2026-11-30"), "last graded prints on aspect rows");
    ok(lineOf((await runPerf(w, ["--aspect", "adherence", "--all"])).stdout, "glm-5.1:cloud").includes("[superseded by glm-5.2:cloud]"));
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});

test("perf --aspect (guard): a successor with no grade in that aspect hides nobody there", async () => {
  const w = family(20, { elderVision: true });
  try {
    const out = (await runPerf(w, ["--aspect", "vision"])).stdout;
    ok(lineOf(out, "glm-5.1:cloud").includes("n= 20"), `the only graded vision row stays\n${out}`);
    ok(!out.includes("superseded hidden"), out);
  } finally { rmSync(w.dir, { recursive: true, force: true }); }
});
