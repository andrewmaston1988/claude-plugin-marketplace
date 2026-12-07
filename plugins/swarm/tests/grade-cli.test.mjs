import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, isAbsolute, basename } from "node:path";
import { tmpdir } from "node:os";
import { runCli, runCliInProcess } from "./helpers/cli.mjs";
import { ASPECTS } from "../src/aspects.mjs";
import { writeRosterEntry } from "../src/roster.mjs";
import { formatClosing } from "../src/results.mjs";

function tmp() {
  return mkdtempSync(join(tmpdir(), "swarm-grade-cli-"));
}

// A finished run on disk: two :cloud leaves and one Claude leaf — all three
// gradeable since grade-claude-tiers.
function fakeRun(dir) {
  const run = join(dir, "run-1");
  mkdirSync(join(run, "results"), { recursive: true });
  const write = (id, obj) => writeFileSync(join(run, "results", `${id}.json`), JSON.stringify(obj, null, 2));
  write("icons", { id: "icons", provider: "ollama", model: "glm-5.2:cloud", ok: true, exit: 0, durationMs: 41000, numTurns: 6, output: "…" });
  write("pack", { id: "pack", provider: "ollama", model: "kimi-k2.7-code:cloud", ok: true, exit: 0, durationMs: 90000, numTurns: 12, output: "…" });
  write("verdict", { id: "verdict", provider: "claude", model: "claude-sonnet-5", ok: true, exit: 0, durationMs: 5000, output: "…" });
  writeManifest(run, ["icons", "pack", "verdict"]);
  return run;
}

// grade --init lists only leaves the run's manifest names, so a fixture adding results names them too.
function writeManifest(run, ids) {
  writeFileSync(join(run, "manifest.json"), JSON.stringify({ tasks: ids.map((id) => ({ id, effort: null })) }));
}

// A store already carrying rows, so "in use" means something before the batch.
function writeStore(home, rows) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "model-scores.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

const storedRows = (home) => readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

// One fully graded row per leaf, so appendRows' unrelated rules stay quiet.
function graded(leaf, extra) {
  return { leaf, outcome: "completed", note: "", grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 }, ...extra };
}

function writeBatch(path, run, rows) {
  writeFileSync(path, JSON.stringify({ resultsDir: run, session: "abc123", rows }));
}

test("grade --init: one row per model leaf, Claude leaves included", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const r = await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0, r.stderr);
    const batch = JSON.parse(readFileSync(join(run, "grades.json"), "utf8"));
    equal(batch.rows.length, 3);
    ok(batch.rows.some((x) => x.leaf === "verdict"), "the Claude leaf gets a row too");
    // Blind: the grader judges the output, not the name on it — grade --file reads the model from disk.
    for (const row of batch.rows) ok(!("model" in row) && !("provider" in row), `${row.leaf} names no model or provider`);
    // every aspect key present and null — the skeleton is a form to fill, and
    // validation refuses it until it has been
    for (const row of batch.rows) {
      for (const a of ASPECTS) equal(row.grades[a], null, `${row.leaf}.${a}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stored rows keep provider identity though the skeleton names none", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    writeFileSync(join(run, "results", "same-ollama.json"), JSON.stringify({
      id: "same-ollama", provider: "ollama", runner: "claude", model: "same-model",
      ok: true, exit: 0, durationMs: 1000, output: "…",
    }));
    writeFileSync(join(run, "results", "same-codex.json"), JSON.stringify({
      id: "same-codex", provider: "codex", runner: "codex", model: "same-model",
      ok: true, exit: 0, durationMs: 1000, output: "…",
    }));
    writeManifest(run, ["icons", "pack", "verdict", "same-ollama", "same-codex"]);
    const home = join(dir, "home");
    const init = await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: home } });
    equal(init.status, 0, init.stderr);
    const batch = JSON.parse(readFileSync(join(run, "grades.json"), "utf8"));
    const same = batch.rows.filter((r) => r.leaf.startsWith("same-"));
    equal(same.length, 2);

    const filled = {
      resultsDir: run,
      session: "abc123",
      rows: same.map((r) => ({
        leaf: r.leaf, domain: "node", outcome: "completed", note: "",
        grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 },
      })),
    };
    writeFileSync(join(run, "grades-provider.json"), JSON.stringify(filled));
    const landed = await runCliInProcess(["grade", "--file", join(run, "grades-provider.json")], { cwd: dir, env: { SWARM_HOME: home } });
    equal(landed.status, 0, landed.stderr);
    const rows = readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    deepEqual(rows.filter((r) => r.model === "same-model").map((r) => r.provider).sort(), ["codex", "ollama"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --init: a run with only agentless nodes says so rather than writing an empty form", async () => {
  const dir = tmp();
  try {
    const run = join(dir, "agentless-only");
    mkdirSync(join(run, "results"), { recursive: true });
    writeFileSync(join(run, "results", "a.json"), JSON.stringify({ id: "a", ok: true }));
    const r = await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 1);
    ok(r.stderr.includes("no gradeable leaves"), r.stderr);
    ok(!existsSync(join(run, "grades.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: an untouched skeleton is refused and nothing is written", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: home } });
    const r = await runCliInProcess(["grade", "--file", join(run, "grades.json")], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 1);
    ok(r.stderr.includes("session"), r.stderr);
    ok(!existsSync(join(home, "model-scores.jsonl")), "the store was created from an untouched form");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: a leaf with no result on disk fails loudly and writes nothing", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(dir, "grades.json");
    writeFileSync(p, JSON.stringify({
      resultsDir: run,
      session: "abc123",
      rows: [{ leaf: "ghost", domain: "godot", outcome: "completed", note: "", grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 } }],
    }));
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 1);
    ok(r.stderr.includes("ghost"), r.stderr);
    ok(r.stderr.includes("cannot be fabricated"), r.stderr);
    ok(!existsSync(join(home, "model-scores.jsonl")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: a filled batch lands, with model and mechanical taken from the result", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(dir, "grades.json");
    writeFileSync(p, JSON.stringify({
      resultsDir: run,
      session: "abc123",
      rows: [
        // the batch claims sonnet; the result says glm — the result wins
        { leaf: "icons", provider: "claude", model: "claude-sonnet-5", domain: "godot", outcome: "completed", note: "",
          grades: { adherence: 9, handoff: 7, truthfulness: 8, depth: 8, geometry: 8 } },
        { leaf: "pack", domain: "godot", outcome: "session-died", note: "died on an image read" },
      ],
    }));
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const rows = readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    equal(rows.length, 2);
    equal(rows[0].model, "glm-5.2:cloud");
    equal(rows[0].mechanical.numTurns, 6);
    equal(rows[0].mechanical.durationMs, 41000);
    equal(rows[1].grades, undefined, "a no-output row carried grades");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The declared columns come from the roster the reader serves, envelope and all
// — a reader still parsing the flat file records null for every provider.
test("grade --file records declared capabilities from the roster the reader serves", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    writeRosterEntry("ollama", {
      hydratedAt: Date.now(),
      source: null,
      models: [{
        provider: "ollama", model: "glm-5.2:cloud",
        capabilities: ["tools"], contextLength: 1000000, parameterCount: 756162687872,
      }],
    }, { SWARM_HOME: home });
    const p = join(dir, "grades.json");
    writeFileSync(p, JSON.stringify({
      resultsDir: run,
      session: "abc123",
      rows: [{ leaf: "icons", domain: "godot", outcome: "completed", note: "", grades: { adherence: 9, handoff: 7, truthfulness: 8, depth: 8 } }],
    }));
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const rows = readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    deepEqual(rows[0].declared, { capabilities: ["tools"], contextLength: 1000000, parameterCount: 756162687872 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the task field ───────────────────────────────────────────────────────────

test("grade --file: stores task when given and leaves it out when deleted", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(dir, "grades.json");
    writeBatch(p, run, [
      graded("icons", { domain: "node", task: "review" }),
      graded("pack", { domain: "node" }),
    ]);
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const rows = storedRows(home);
    equal(rows[0].task, "review", "a given task is stored");
    ok(!("task" in rows[1]), "an absent task stays absent — the field is optional");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: a new task is appended with a warning naming the nearest in-use task, never refused", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    writeStore(home, [{ resultsDir: "/runs/old", leaf: "old", domain: "rust", task: "review" }]);
    const p = join(dir, "grades.json");
    // A transposition of "review": distance 2, within the cap for a 6-char token.
    writeBatch(p, run, [graded("icons", { domain: "node", task: "reveiw" })]);
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    equal(storedRows(home).find((x) => x.leaf === "icons").task, "reveiw", "the new task was stored as written");
    ok(r.stderr.includes("new task"), r.stderr);
    ok(r.stderr.includes("review"), `the warning names the nearest task in use: ${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the closed domain list: block once, confirm, then it is in use ──────────

const ELEVEN = ["python", "node", "web", "rust", "android", "godot", "csharp", "shell", "docs", "visual", "research"];

test("grade --file: an unknown domain refuses the whole batch — nothing appended — and teaches the eleven, the nearest and --new-domain", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    // javascript predates the closed list, so it is in use; the batch's
    // misspelling is not, and is within one edit of it.
    writeStore(home, [{ resultsDir: "/runs/old", leaf: "old", domain: "javascript", task: "review" }]);
    const p = join(dir, "grades.json");
    writeBatch(p, run, [
      graded("icons", { domain: "javscript" }),
      graded("pack", { domain: "node" }), // a legal row in the same batch must not land either
    ]);
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 1);
    for (const d of ELEVEN) ok(r.stderr.includes(d), `${d} missing from the refusal:\n${r.stderr}`);
    ok(r.stderr.includes("javascript"), `the nearest in-use value is named:\n${r.stderr}`);
    ok(r.stderr.includes("--new-domain"), r.stderr);
    deepEqual(storedRows(home).map((x) => x.leaf), ["old"], "the refused batch was not partially appended");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: --new-domain accepts exactly that value for the batch, and once stored it passes without the flag", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const first = join(dir, "grades-first.json");
    writeBatch(first, run, [graded("icons", { domain: "javscript" })]);
    const refused = await runCliInProcess(["grade", "--file", first], { cwd: dir, env: { SWARM_HOME: home } });
    equal(refused.status, 1, "the first run is refused (block once)");
    // Spawned: the flag reaches the command through argv.
    const confirmed = await runCli(["grade", "--file", first, "--new-domain", "javscript"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(confirmed.status, 0, confirmed.stderr);
    equal(storedRows(home)[0].domain, "javscript");

    const second = join(dir, "grades-second.json");
    writeBatch(second, run, [graded("pack", { domain: "javscript" })]);
    const pass = await runCliInProcess(["grade", "--file", second], { cwd: dir, env: { SWARM_HOME: home } });
    equal(pass.status, 0, pass.stderr);
    deepEqual(storedRows(home).map((x) => x.domain), ["javscript", "javscript"], "a stored value is in use for good");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: --new-domain naming a different value does not unblock the refused one", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(dir, "grades.json");
    writeBatch(p, run, [graded("icons", { domain: "javscript" })]);
    const r = await runCli(["grade", "--file", p, "--new-domain", "javascript"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 1, "one confirmation confirms exactly one value");
    ok(!existsSync(join(home, "model-scores.jsonl")), "nothing was appended");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: a domain in DOMAINS with no stored rows passes without a domain warning", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(dir, "grades.json");
    writeBatch(p, run, [graded("icons", { domain: "godot" })]);
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    ok(!r.stderr.includes("DOMAINS") && !r.stderr.includes("--new-domain"), `an ordinary domain is not warned about:\n${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The closing block is the only mechanical prompt to grade — a SKILL.md step is
// trust, and the store only fills if something asks. It must be printed by the
// engine, last, and carry a runnable command.
test("formatClosing: a run with :cloud leaves ends by asking for a grade", () => {
  const out = formatClosing({
    summaryPath: "C:/runs/r1/summary.json",
    gradeable: { count: 5, resultsDir: "C:/runs/r1", cli: "C:/swarm/scripts/swarm.mjs" },
  });
  ok(out.includes("<IMPORTANT>"), out);
  ok(out.includes("5 results are awaiting grading"), out);
  ok(out.includes("MUST always complete this step"), out);
  ok(out.includes("grade --init C:/runs/r1"), out);
  ok(out.includes("C:/swarm/scripts/swarm.mjs"), out);
  // the call to action is the tail of the block, after every path and count
  ok(out.indexOf("<IMPORTANT>") > out.indexOf("summary.json"), out);
});

// Since grade-claude-tiers an all-Claude run IS gradeable; the no-ask case
// is a run with nothing but agentless nodes (count 0).
test("formatClosing: a run with no gradeable leaves is not asked to grade", () => {
  const out = formatClosing({
    summaryPath: "C:/runs/r1/summary.json",
    gradeable: { count: 0, resultsDir: "C:/runs/r1", cli: "C:/swarm/scripts/swarm.mjs" },
  });
  ok(!out.includes("grade"), out);
  // and a caller that passes nothing at all behaves the same
  ok(!formatClosing({ summaryPath: "C:/runs/r1/summary.json" }).includes("grade"));
});

test("perf: an empty store prints all eleven aspects at n=0", async () => {
  const dir = tmp();
  try {
    // Bare `perf` is now the ranked overall table; --aspects is the aspect view.
    const r = await runCliInProcess(["perf", "--aspects"], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0, r.stderr);
    for (const a of ASPECTS) ok(r.stdout.includes(a), `${a} missing from an empty-store table`);
    ok(r.stdout.includes("n=0"), r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("perf: an unknown aspect fails with the valid list", async () => {
  const dir = tmp();
  try {
    const r = await runCliInProcess(["perf", "--aspect", "godot"], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 1);
    ok(r.stderr.includes("unknown aspect"), r.stderr);
    ok(r.stderr.includes("discrimination"), r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Red input for the agentless-sentinel fix (fresh review of PR #228):
// normalization stamps compute/integrate/manifest nodes with a display
// sentinel model that reaches results/<id>.json, so a truthy-model
// gradeable filter hands them skeleton rows.
// A relative dir given to --init (the normal case when cwd IS the runs dir)
// must land absolute in grades.json — canonicalRunKey never resolves against
// a cwd, so a relative resultsDir can never match a later run-dir walk.
test("grade --init: a relative dir argument is stored as an absolute resultsDir", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const r = await runCliInProcess(["grade", "--init", "run-1"], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0, r.stderr);
    const batch = JSON.parse(readFileSync(join(run, "grades.json"), "utf8"));
    ok(isAbsolute(batch.resultsDir), batch.resultsDir);
    equal(resolve(batch.resultsDir), resolve(run));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A grades.json can carry a relative resultsDir left over from a `grade --init
// <name>` run from the runs root — that's the dir's OWN basename, relative to
// wherever --init ran, not to grades.json's location. grades.json lives inside
// the results dir, so the dir holding grades.json already IS the results dir;
// resolving the relative string underneath it would double the path segment.
test("grade --file: a relative resultsDir is the directory holding grades.json itself, not a child of it", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(run, "grades.json");
    writeFileSync(p, JSON.stringify({
      resultsDir: basename(run),
      session: "abc123",
      rows: [
        { leaf: "verdict", domain: "godot", outcome: "completed", note: "",
          grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 } },
      ],
    }));
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    const rows = readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    equal(rows.length, 1);
    ok(isAbsolute(rows[0].resultsDir), rows[0].resultsDir);
    equal(resolve(rows[0].resultsDir), resolve(run));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --init: a sentinel-model (compute) result gets no row", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    writeFileSync(join(run, "results", "dedupe.json"), JSON.stringify({ id: "dedupe", model: "compute", ok: true }));
    writeManifest(run, ["icons", "pack", "verdict", "dedupe"]);
    const r = await runCliInProcess(["grade", "--init", run], { cwd: dir, env: { SWARM_HOME: join(dir, "home") } });
    equal(r.status, 0, r.stderr);
    const batch = JSON.parse(readFileSync(join(run, "grades.json"), "utf8"));
    equal(batch.rows.length, 3);
    ok(!batch.rows.some((x) => x.leaf === "dedupe"), "a compute node produced a row");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: a corrupt roster does not abort the batch; declared is recorded as null", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const corrupt = '{"models":[{"model":"glm-5';
    writeFileSync(join(home, "models-cache.json"), corrupt);
    const filled = {
      resultsDir: run,
      session: "abc123",
      rows: [{
        leaf: "icons", provider: "ollama", domain: "node", outcome: "completed", note: "",
        grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 },
      }],
    };
    writeFileSync(join(run, "grades-corrupt.json"), JSON.stringify(filled));
    const r = await runCliInProcess(["grade", "--file", join(run, "grades-corrupt.json")], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    ok(r.stderr.includes("not in the model roster"), r.stderr);
    const rows = readFileSync(join(home, "model-scores.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    equal(rows[0].declared, null);
    equal(readFileSync(join(home, "models-cache.json"), "utf8"), corrupt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: two new domains land in one run when --new-domain names each", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    const p = join(dir, "grades.json");
    writeBatch(p, run, [graded("icons", { domain: "elixir" }), graded("pack", { domain: "haskell" })]);
    const r = await runCliInProcess(["grade", "--file", p, "--new-domain", "elixir", "--new-domain", "haskell"], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
    deepEqual(storedRows(home).map((x) => x.domain).sort(), ["elixir", "haskell"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("grade --file: a confirmed domain stays in use after its only leaf is re-graded under another domain", async () => {
  const dir = tmp();
  try {
    const run = fakeRun(dir);
    const home = join(dir, "home");
    // The live view keeps only the re-grade (node); the elixir row is still stored.
    writeStore(home, [
      { resultsDir: "/runs/old", leaf: "old", domain: "elixir", ts: "2026-01-01T00:00:00Z" },
      { resultsDir: "/runs/old", leaf: "old", domain: "node", ts: "2026-01-02T00:00:00Z" },
    ]);
    const p = join(dir, "grades.json");
    writeBatch(p, run, [graded("icons", { domain: "elixir" })]);
    const r = await runCliInProcess(["grade", "--file", p], { cwd: dir, env: { SWARM_HOME: home } });
    equal(r.status, 0, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
