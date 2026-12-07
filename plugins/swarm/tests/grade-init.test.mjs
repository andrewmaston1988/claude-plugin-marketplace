import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runCliInProcess } from "./helpers/cli.mjs";
import { ASPECTS } from "../src/aspects.mjs";
import { DOMAIN_HINT, TASK_HINT } from "../src/grade-fields.mjs";
import { validateRow } from "../src/scores.mjs";
import { OUTCOME_CHOICES, buildSkeleton, noteFor, outcomeFor, tldrLine } from "../src/grade-init.mjs";

const PLACEHOLDER = OUTCOME_CHOICES;

function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-grade-init-"));
}

// A finished run whose leaves span every state the pre-fill can read.
function fakeRun(dir) {
  const run = join(dir, "run-1");
  mkdirSync(join(run, "results"), { recursive: true });
  const write = (id, obj) => writeFileSync(join(run, "results", `${id}.json`), JSON.stringify(obj, null, 2));
  write("clean", { id: "clean", provider: "ollama", model: "glm-5.2:cloud", ok: true, exit: 0, durationMs: 41000, output: "TL;DR: moved the icons across.\n\nDetail follows." });
  write("slow", { id: "slow", model: "kimi-k2.7-code:cloud", ok: false, exit: null, timedOut: true, durationMs: 600000, output: "was mid-edit" });
  write("broke", { id: "broke", model: "sonnet", ok: false, exit: 1, durationMs: 9000, output: "TypeError: x is not a function" });
  write("silent", { id: "silent", model: "haiku", ok: true, exit: 0, durationMs: 3000, output: "" });
  write("old", { id: "old", model: "haiku", ok: true, exit: 0, output: "from an earlier run" });
  writeFileSync(join(run, "manifest.json"), JSON.stringify({ tasks: ["clean", "slow", "broke", "silent"].map((id) => ({ id })) }));
  return run;
}

const leaf = (id, result) => ({ id, model: "m", resultPath: `/r/${id}.json`, transcriptPath: `/r/${id}.log`, result });

test("grade --init pre-fills a clean leaf's outcome as completed", () => {
  equal(outcomeFor({ ok: true, exit: 0, output: "done" }), "completed", "an ok leaf with output is completed, not a placeholder");
});

test("grade --init pre-fills a timed-out leaf's outcome as timeout", () => {
  equal(outcomeFor({ ok: false, exit: null, timedOut: true, output: "was mid-edit" }), "timeout", "the record's timedOut flag wins over the generic failure");
});

test("grade --init pre-fills a failed leaf's outcome as failed", () => {
  equal(outcomeFor({ ok: false, exit: 1, output: "boom" }), "failed", "a non-timeout non-zero exit is failed");
});

// The provider ran dry or throttled the leaf: a machinery fact the engine
// recorded, not a judgement about the model. Pre-filling `failed` blames it.
test("grade --init pre-fills quota and rate-limited from the recorded failureClass", () => {
  equal(outcomeFor({ ok: false, exit: 1, failureClass: "quota", output: "usage limit reached" }), "quota");
  equal(outcomeFor({ ok: false, exit: 1, failureClass: "rate-limited", output: "429 too many requests" }), "rate-limited");
});

// `harness` is the grader's diagnosis after reading the transcript — the engine
// never knows it, so a stray failureClass must not smuggle it into the skeleton.
test("grade --init never pre-fills harness — it is the grader's diagnosis", () => {
  equal(outcomeFor({ ok: false, exit: 1, failureClass: "harness", output: "lost path" }), "failed");
});

test("grade --init never pre-fills wrong — it is the grader's judgement", () => {
  for (const result of [{ ok: true, output: "x" }, { ok: false, output: "x" }, { ok: false, timedOut: true, output: "x" }]) {
    ok(outcomeFor(result) !== "wrong", "wrong is a verdict only a human reaches; the pre-fill must never reach it");
  }
});

test("grade --init leaves the outcome placeholder when the leaf said nothing", () => {
  equal(outcomeFor({ ok: true, exit: 0, output: "" }), PLACEHOLDER, "a leaf with no output cannot be called completed, however it exited");
  equal(outcomeFor({ ok: true, exit: 0, output: "   \n" }), PLACEHOLDER, "whitespace-only output is no output");
});

test("grade --init still pre-fills timeout/failed for a leaf that produced no output", () => {
  equal(outcomeFor({ ok: false, timedOut: true, output: "" }), "timeout", "the state settles it even with no output");
  equal(outcomeFor({ ok: false, exit: 1, output: "" }), "failed", "the state settles it even with no output");
});

test("grade --init leaves the outcome placeholder when no state is recorded", () => {
  equal(outcomeFor(null), PLACEHOLDER, "an absent record keeps the placeholder");
  equal(outcomeFor({}), PLACEHOLDER, "a record with no ok flag keeps the placeholder");
  equal(outcomeFor({ ok: null, output: "x" }), PLACEHOLDER, "a null ok flag keeps the placeholder");
});

test("grade --init quotes the leaf's own TL;DR line", () => {
  equal(tldrLine("tl;dr: moved the icons across.\n\nDetail."), "tl;dr: moved the icons across.", "the TL;DR line is matched case-insensitively");
  equal(noteFor({ output: "TL;DR: moved the icons across.\n\nDetail." }), 'leaf says: "TL;DR: moved the icons across."', "the note is attributed to the leaf, not written as a verdict");
});

test("grade --init falls back to the first non-empty line when there is no TL;DR", () => {
  equal(noteFor({ output: "\n\n  TypeError: x is not a function\n  at foo" }), 'leaf says: "TypeError: x is not a function"', "the first non-empty line is the fallback claim");
});

test("grade --init truncates a long note to about 200 characters", () => {
  const note = noteFor({ output: "x".repeat(500) });
  ok(note.length <= 'leaf says: "'.length + 200 + '…"'.length, `a note must stay short (got ${note.length} chars)`);
  ok(note.endsWith('…"'), "a truncated note is marked as truncated");
});

test("grade --init leaves the note empty when the leaf produced no output", () => {
  equal(noteFor({ output: "" }), "", "no output means no claim to quote");
  equal(noteFor(null), "", "an absent record means no claim to quote");
});

test("buildSkeleton pre-fills outcome and note per leaf, and never a grade", () => {
  const skeleton = buildSkeleton([
    leaf("clean", { ok: true, exit: 0, output: "TL;DR: done" }),
    leaf("slow", { ok: false, timedOut: true, output: "was mid-edit" }),
  ], { resultsDir: "/r" });
  equal(skeleton.rows[0].outcome, "completed", "clean leaf");
  equal(skeleton.rows[0].note, 'leaf says: "TL;DR: done"', "clean leaf note");
  equal(skeleton.rows[1].outcome, "timeout", "timed-out leaf");
  for (const row of skeleton.rows) {
    for (const a of ASPECTS) equal(row.grades[a], null, `${row.leaf}.${a} must never be pre-filled`);
  }
});

test("grade --init writes pre-filled rows and still refuses to be appended unfilled", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const r = await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0, r.stderr);
    const batch = JSON.parse(readFileSync(join(run, "grades.json"), "utf8"));
    deepEqual(batch.rows.map((row) => row.leaf).sort(), ["broke", "clean", "silent", "slow"], "only leaves from this run's manifest get grade rows");
    const by = Object.fromEntries(batch.rows.map((row) => [row.leaf, row]));
    equal(by.clean.outcome, "completed", "clean leaf");
    equal(by.clean.note, 'leaf says: "TL;DR: moved the icons across."', "clean leaf note");
    equal(by.slow.outcome, "timeout", "timed-out leaf");
    equal(by.broke.outcome, "failed", "failed leaf");
    equal(by.silent.outcome, PLACEHOLDER, "a silent leaf keeps the placeholder");
    equal(by.silent.note, "", "a silent leaf has no claim to quote");
    // the skeleton is still a form, not a grade
    const unfilled = await runCliInProcess(["grade", "--file", join(run, "grades.json")], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    ok(unfilled.status !== 0, "an untouched skeleton must not append to the store");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("noteFor states an UNCOMMITTED_WORK failure from the engine's measurement", () => {
  const note = noteFor({
    ok: false, errorCode: "UNCOMMITTED_WORK", uncommitted: { files: 2, commitsAhead: 1 },
    output: "UNCOMMITTED_WORK: 2 files left uncommitted", rawOutput: "TL;DR: finished everything",
  });
  ok(note.includes("2 uncommitted files") && note.includes("1 commit ahead"), note);
  ok(!note.includes("finished everything"), "the leaf's own claim is not the note");
});

test("noteFor says an UNCOMMITTED_WORK tree could not be measured when git could not answer", () => {
  const note = noteFor({
    ok: false, errorCode: "UNCOMMITTED_WORK", uncommitted: { files: null, commitsAhead: 0 },
    output: "UNCOMMITTED_WORK: the tree could not be measured",
  });
  ok(note.includes("could not be measured") && !note.includes("null"), note);
});

// ── task field and in-use visibility ─────────────────────────────────────────

test("buildSkeleton marks every row's task and domain with the shared placeholders", () => {
  const skeleton = buildSkeleton([leaf("a", { ok: true, output: "x" })], { resultsDir: "/r" });
  equal(skeleton.rows[0].task, `<${TASK_HINT}>`, "the skeleton asks for a task on every row");
  equal(skeleton.rows[0].domain, `<${DOMAIN_HINT}>`, "the domain placeholder is built from the one hint");
});

test("the skeleton's domain placeholder is refused with the shared DOMAIN_HINT wording", () => {
  const [row] = buildSkeleton([leaf("a", { ok: true, output: "x" })], { resultsDir: "/r" }).rows;
  const errs = validateRow(row);
  const domainErr = errs.find((e) => e.startsWith("domain:"));
  ok(domainErr && domainErr.includes(DOMAIN_HINT), `domain error must quote the skeleton's own hint:\n${errs.join("\n")}`);
  ok(errs.some((e) => e.startsWith("task:") && e.includes("delete the field")), "an untouched task placeholder must be refused:\n" + errs.join("\n"));
});

test("buildSkeleton carries inUse from the injected rows, most-used first and deduped", () => {
  const first = { resultsDir: "/r", leaf: "a", domain: "rust", task: "review" };
  const regrade = { resultsDir: "/r", leaf: "a", domain: "rust", task: "implementation" }; // newest wins
  const other = { resultsDir: "/r", leaf: "b", domain: "node", task: "review" };
  const skeleton = buildSkeleton([leaf("a", { ok: true, output: "x" })], { resultsDir: "/r", rows: [first, regrade, other] });
  // A re-graded leaf counts once, so both domains are at 1 and the tie is
  // alphabetical; the surviving task is the re-grade's, not the first row's.
  deepEqual(skeleton.inUse, { domains: { node: 1, rust: 1 }, tasks: { implementation: 1, review: 1 } });
});

test("grade --init writes inUse from the store and prints the in-use values", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const stored = [
      { resultsDir: "/runs/a", leaf: "x", domain: "rust", task: "review" },
      { resultsDir: "/runs/a", leaf: "y", domain: "rust", task: "review" },
      { resultsDir: "/runs/a", leaf: "z", domain: "node", task: "plan" },
    ];
    writeFileSync(join(home, "model-scores.jsonl"), stored.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const r = await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const batch = JSON.parse(readFileSync(join(run, "grades.json"), "utf8"));
    deepEqual(batch.inUse, { domains: { rust: 2, node: 1 }, tasks: { review: 2, plan: 1 } }, "most-used first");
    ok(r.stdout.includes("in use — domains:"), r.stdout);
    ok(r.stdout.includes("rust 2") && r.stdout.includes("node 1"), r.stdout);
    ok(r.stdout.includes("in use — tasks:"), r.stdout);
    ok(r.stdout.includes("review 2") && r.stdout.includes("plan 1"), r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
