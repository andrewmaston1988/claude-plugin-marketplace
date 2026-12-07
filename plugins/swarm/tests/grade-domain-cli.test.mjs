import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { runCli, runCliInProcess } from "./helpers/cli.mjs";
import { tmp, fakeRun, writeStore, storedRows, graded, writeBatch } from "./helpers/grade-fixtures.mjs";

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
