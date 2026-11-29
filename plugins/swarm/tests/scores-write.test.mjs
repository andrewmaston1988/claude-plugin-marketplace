import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { equal, deepEqual, ok, throws } from "node:assert/strict";
import { readFileSync, existsSync, appendFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateRow, appendRows, readRows, aggregate } from "../src/scores.mjs";
import { ASPECTS, OUTCOMES } from "../src/aspects.mjs";
import { row, tmp } from "./helpers/score-fixtures.mjs";

// A stored-shape row, provider-less like pre-rule history; writable() adds the provider a NEW write must name.
const writable = (over = {}) => ({ ...row(), provider: "ollama", ...over });

// ── validateRow ───────────────────────────────────────────────────────────────

test("validateRow: a fully-populated row passes", () => {
  deepEqual(validateRow(writable()), []);
});

test("validateRow: a row with every capability aspect absent passes", () => {
  deepEqual(validateRow(writable({ grades: { adherence: 7, handoff: 7, truthfulness: 7, depth: 7 } })), []);
});

test("validateRow: an explicit null capability aspect passes — that is the N/A case", () => {
  deepEqual(validateRow(writable({ grades: { adherence: 7, handoff: 7, truthfulness: 7, depth: 7, vision: null } })), []);
});

test("validateRow: an aspect key outside the closed set is rejected", () => {
  const errs = validateRow(writable({ grades: { ...row().grades, godot: 8 } }));
  ok(errs.some((e) => e.startsWith("grades.godot")), errs.join(" | "));
});

test("validateRow: a missing universal aspect is rejected", () => {
  const { adherence, ...rest } = row().grades;
  const errs = validateRow(writable({ grades: rest }));
  ok(errs.some((e) => e.startsWith("grades.adherence")), errs.join(" | "));
});

// The load-bearing case: an untouched `grade --init` skeleton has every grade
// null, which a presence-only check accepts while shipping an empty row.
test("validateRow: a universal aspect present but null is rejected", () => {
  const errs = validateRow(writable({ grades: { adherence: null, handoff: null, truthfulness: null, depth: null } }));
  for (const a of ["adherence", "handoff", "truthfulness", "depth"]) {
    ok(errs.some((e) => e.startsWith(`grades.${a}`)), `${a} not flagged: ${errs.join(" | ")}`);
  }
});

test("validateRow: an untouched grade --init skeleton is not appendable", () => {
  const skeleton = {
    resultsDir: "C:/runs/review-1",
    leaf: "icons",
    model: "glm-5.2:cloud",
    domain: "<lowercase ecosystem — e.g. godot, rust, images, this-repo>",
    outcome: `<${OUTCOMES.join(" | ")}>`,
    note: "",
    assessedBy: { session: "abc123", date: "2026-08-23" },
    grades: Object.fromEntries(ASPECTS.map((a) => [a, null])),
  };
  const errs = validateRow(skeleton);
  ok(errs.some((e) => e.startsWith("domain:")), errs.join(" | "));
  ok(errs.some((e) => e.startsWith("outcome:")), errs.join(" | "));
});

for (const bad of [0, 11, 7.5, "8", true]) {
  test(`validateRow: grade ${JSON.stringify(bad)} is rejected`, () => {
    const errs = validateRow(writable({ grades: { ...row().grades, depth: bad } }));
    ok(errs.some((e) => e.startsWith("grades.depth")), errs.join(" | "));
  });
}

test("validateRow: an unknown outcome is rejected, and does not cascade into grade errors", () => {
  const errs = validateRow(writable({ outcome: "finished" }));
  ok(errs.some((e) => e.startsWith("outcome:")), errs.join(" | "));
  ok(!errs.some((e) => e.startsWith("grades")), `cascade: ${errs.join(" | ")}`);
});

for (const outcome of ["completed", "wrong"]) {
  test(`validateRow: grades absent on ${outcome} are rejected — output existed`, () => {
    const { grades, ...rest } = row();
    const errs = validateRow({ ...rest, outcome, note: "n/a" });
    ok(errs.some((e) => e.startsWith("grades:")), errs.join(" | "));
  });
}

// Padding passed the lowercase check while `aggregate` filters on `===`, so a
// stored " godot " would match no query and never raise anything.
test("validateRow: a whitespace-padded domain is rejected, not silently stored", () => {
  const errs = validateRow(writable({ domain: " godot " }));
  ok(errs.some((e) => e.startsWith("domain")), errs.join(" | "));
  deepEqual(aggregate([row({ domain: " godot ", note: "x" })], { aspect: "depth", domain: "godot" }).aspects[0].cells, []);
});

// A domain is ONE token naming the ecosystem. The store had 370 "this-repo" rows
// (the skeleton hint's own example) and composites like "rust+plans" that no
// query decomposes (operator, 2026-09-05).
for (const bad of ["Godot", "", "   ", undefined, "this-repo", "this repo", "rust+plans", "plans+rust", "web-research/test-architecture", "repo", "general", "misc"]) {
  test(`validateRow: domain ${JSON.stringify(bad)} is rejected`, () => {
    const errs = validateRow(writable({ domain: bad }));
    ok(errs.some((e) => e.startsWith("domain")), errs.join(" | "));
  });
}

// Superseded by "Claude tiers are accepted" below (grade-claude-tiers,
// 2026-08-31): Claude models are now in scope; the junk-string rejection
// this test also carried lives in that case's not-a-model assertion.

test("validateRow: a grade <= 4 with no note is rejected", () => {
  const errs = validateRow(writable({ grades: { ...row().grades, depth: 4 } }));
  ok(errs.some((e) => e.startsWith("note:")), errs.join(" | "));
  deepEqual(validateRow(writable({ grades: { ...row().grades, depth: 4 }, note: "shallow — restated the prompt" })), []);
});

test("validateRow: outcome other than completed with no note is rejected", () => {
  const errs = validateRow(writable({ outcome: "wrong" }));
  ok(errs.some((e) => e.startsWith("note:")), errs.join(" | "));
});

test("validateRow: a row with no resultsDir is rejected — it cannot be deduped", () => {
  const errs = validateRow(writable({ resultsDir: undefined }));
  ok(errs.some((e) => e.startsWith("resultsDir:")), errs.join(" | "));
});

test("validateRow: a row with no assessedBy.session is rejected", () => {
  ok(validateRow(writable({ assessedBy: {} })).some((e) => e.startsWith("assessedBy.session")));
  ok(validateRow(writable({ assessedBy: undefined })).some((e) => e.startsWith("assessedBy.session")));
});

// ── appendRows ────────────────────────────────────────────────────────────────

test("appendRows: one invalid row in a batch writes nothing and leaves the file byte-identical", () => {
  const dir = tmp();
  try {
    const p = join(dir, "model-scores.jsonl");
    appendRows([writable({ leaf: "a" })], p);
    const before = readFileSync(p);
    const batch = [writable({ leaf: "b" }), writable({ leaf: "c" }), writable({ leaf: "d", outcome: "nope" }), writable({ leaf: "e" }), writable({ leaf: "f" })];
    throws(() => appendRows(batch, p), /refusing to append 5 row\(s\)/);
    ok(before.equals(readFileSync(p)), "the store changed despite a rejected batch");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendRows: a valid batch appends exactly N lines, each parsing on its own", () => {
  const dir = tmp();
  try {
    const p = join(dir, "model-scores.jsonl");
    equal(appendRows([writable({ leaf: "a" }), writable({ leaf: "b" }), writable({ leaf: "c" })], p), 3);
    const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
    equal(lines.length, 3);
    for (const l of lines) JSON.parse(l);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendRows: creates a missing file, and a second append neither truncates nor duplicates", () => {
  const dir = tmp();
  try {
    const p = join(dir, "nested", "model-scores.jsonl");
    ok(!existsSync(p));
    appendRows([writable({ leaf: "a" })], p);
    appendRows([writable({ leaf: "b" })], p);
    equal(readRows(p).length, 2);
    deepEqual(readRows(p).map((r) => r.leaf), ["a", "b"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendRows: an empty batch is an error, not a silent no-op", () => {
  throws(() => appendRows([], join(tmpdir(), "never-written.jsonl")), /no rows to append/);
});

test("readRows: a torn tail line is skipped rather than aborting the query", async () => {
  const dir = tmp();
  try {
    const p = join(dir, "model-scores.jsonl");
    appendRows([writable({ leaf: "a" }), writable({ leaf: "b" })], p);
    appendFileSync(p, `{"leaf":"torn"${String.fromCharCode(10)}`);
    equal(readRows(p).length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Claude tiers are gradeable (grade-claude-tiers) --------------------
// Red input: the old validator rejected any non-:cloud model with
// "out of scope". A baseline row whose model is a Claude tier must pass;
// a junk model name must still fail (two families, not any string).
test("validateRow: a Claude tier needs its provider named; shorthand and junk models fail", () => {
  for (const model of ["claude-sonnet-5", "claude-haiku-4-5-20251001"]) {
    deepEqual(validateRow(writable({ model, provider: "claude" })), []);
    // the id's prefix no longer stands in for the provider
    ok(validateRow(writable({ model, provider: undefined })).some((e) => e.startsWith("provider:")), model);
  }
  for (const model of ["sonnet", "Opus", "haiku", "fable"]) {
    ok(validateRow(writable({ model })).some((e) => e.startsWith("model:")), model);
  }
  const errs = validateRow(writable({ model: "" }));
  ok(errs.some((e) => e.startsWith("model:")), String(errs));
});

test("validateRow: a new write with no provider is refused, even for a :cloud model", () => {
  for (const provider of [undefined, "", "  "]) {
    const errs = validateRow(writable({ model: "glm-5.2:cloud", provider }));
    ok(errs.some((e) => e.startsWith("provider:")), JSON.stringify(provider));
  }
});
