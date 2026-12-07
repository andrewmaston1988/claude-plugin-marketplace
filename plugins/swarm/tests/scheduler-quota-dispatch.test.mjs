import "./helpers/isolate-home.mjs"; import { test } from "node:test";
import { equal, deepEqual, ok } from "node:assert/strict";
import { rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runPlan } from "../src/scheduler.mjs";
import { readResult, initResultsDir } from "../src/results.mjs";
import { writeTaskResult } from "../src/task-key.mjs";
import { keepPriorOnQuota } from "../src/scheduler/finished-leaf.mjs";
import { CFG, tmp, task, plan, fakeSpawnFactory, makeIo } from "./helpers/scheduler-fixtures.mjs";
import { CODEX_QUOTA_JSONL } from "./helpers/codex-quota.mjs";

test("quota: a Codex usage limit pre-fails pending Codex leaves, and one with a fallback hops to it", async () => {
  const dir = tmp();
  try {
    // The fallback leaf runs on Claude, so its wall is the Claude one: the same Codex
    // message on a Claude leaf is a plain failure, not a quota.
    const spawn = fakeSpawnFactory((call) => (call.args[call.args.indexOf("--model") + 1] === "claude-haiku-4-5-20251001"
      ? { exit: 1, output: "Claude AI usage limit reached — try again at 9:58 PM" }
      : { exit: 1, output: CODEX_QUOTA_JSONL }));
    const io = makeIo(spawn);
    const codexCfg = { ...CFG, providers: { codex: { enabled: true, path: "codex", allowedRoots: [dir] } } };
    const p = plan(dir, [
      task("first", { provider: "codex", model: "gpt-6-luna", cwd: dir }),
      task("second", { provider: "codex", model: "gpt-6-luna", cwd: dir }),
      task("saved", { provider: "codex", model: "gpt-6-luna", cwd: dir, fallbackProvider: "claude", fallbackModel: "claude-haiku-4-5-20251001" }),
    ], { concurrency: 1 });
    const r = await runPlan(p, codexCfg, io);
    const states = Object.fromEntries(r.summary.tasks.map((t) => [t.id, t.state]));
    equal(states.first, "quota");
    equal(states.second, "quota", "a pending Codex leaf must be pre-failed, never dispatched");
    equal(states.saved, "quota");
    // A pre-failed leaf writes no result, so the summary row is the only carrier of its
    // provider — what the CLI's quota line reads.
    equal(r.summary.tasks.find((t) => t.id === "second").provider, "codex");
    // first on Codex, saved on Codex, saved on its fallback — second never launched.
    equal(spawn.calls.length, 3);
    equal(spawn.calls[2].args[spawn.calls[2].args.indexOf("--model") + 1], "claude-haiku-4-5-20251001");
    const res = readResult(p.resultsDir, "first");
    equal(res.failureClass, "quota");
    equal(res.quotaResetsAt, "9:58 PM");
    // The fallback hit its own provider's wall in turn; that class survives on the result.
    equal(readResult(p.resultsDir, "saved").quotaResetsAt, "9:58 PM");
    const logLines = readFileSync(join(p.resultsDir, "run.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const fb = logLines.find((l) => l.event === "fallback");
    deepEqual({ from: fb.fromProvider, to: fb.toProvider }, { from: "codex", to: "claude" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A leaf that already finished ok, re-dispatched because its key drifted, must not lose
// its result to a provider that has since run out (operator, 2026-12-06).
const codexCfg = (dir) => ({ ...CFG, providers: { codex: { enabled: true, path: "codex", allowedRoots: [dir] } } });
const onCodex = (id, dir, over = {}) => task(id, { provider: "codex", model: "gpt-6-luna", cwd: dir, ...over });
function finished(p, def) {
  initResultsDir(p.resultsDir);
  writeTaskResult(p.resultsDir, { ...def, prompt: "the old prompt" }, { ok: true, output: "done before" });
}
const runLog = (p) => readFileSync(join(p.resultsDir, "run.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("quota: a re-dispatched finished leaf keeps its ok result and never takes its fallback", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory(() => ({ exit: 1, output: CODEX_QUOTA_JSONL }));
    const done = onCodex("done", dir, { fallbackProvider: "claude", fallbackModel: "claude-haiku-4-5-20251001" });
    const p = plan(dir, [done]);
    finished(p, done);
    const r = await runPlan(p, codexCfg(dir), makeIo(spawn));
    equal(r.summary.tasks.find((t) => t.id === "done").state, "ok");
    const res = readResult(p.resultsDir, "done");
    deepEqual({ ok: res.ok, output: res.output }, { ok: true, output: "done before" });
    equal(spawn.calls.length, 1, "no fallback dispatch for a finished leaf");
    equal(runLog(p).filter((l) => l.event === "kept-ok-on-quota").length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quota: a kept digest leaf still writes digest.md from its prior output", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory(() => ({ exit: 1, output: CODEX_QUOTA_JSONL }));
    const done = onCodex("done", dir, { isDigest: true });
    const p = plan(dir, [done]);
    finished(p, done);
    await runPlan(p, codexCfg(dir), makeIo(spawn));
    equal(readFileSync(join(p.resultsDir, "digest.md"), "utf8"), "done before\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quota: a rate-limited re-run of a finished leaf keeps its result too", () => {
  const prior = { ok: true };
  equal(keepPriorOnQuota({ prior, st: "rate-limited", force: false }), true);
  equal(keepPriorOnQuota({ prior, st: "failed", force: false }), false);
  equal(keepPriorOnQuota({ prior, st: "rate-limited", force: true }), false);
});

test("quota: the fail-fast records a pending finished leaf ok, not quota", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory(() => ({ exit: 1, output: CODEX_QUOTA_JSONL }));
    const done = onCodex("done", dir);
    const p = plan(dir, [onCodex("first", dir), done], { concurrency: 1 });
    finished(p, done);
    const r = await runPlan(p, codexCfg(dir), makeIo(spawn));
    const states = Object.fromEntries(r.summary.tasks.map((t) => [t.id, t.state]));
    deepEqual(states, { first: "quota", done: "ok" });
    equal(spawn.calls.length, 1);
    equal(readResult(p.resultsDir, "done").output, "done before");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quota: a finished leaf's non-quota failure still replaces its result", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory(() => ({ exit: 1, output: "boom" }));
    const done = onCodex("done", dir);
    const p = plan(dir, [done]);
    finished(p, done);
    await runPlan(p, codexCfg(dir), makeIo(spawn));
    equal(readResult(p.resultsDir, "done").ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quota: --force redoes a finished leaf cold, so a quota failure overwrites it", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory(() => ({ exit: 1, output: CODEX_QUOTA_JSONL }));
    const done = onCodex("done", dir);
    const p = plan(dir, [done]);
    finished(p, done);
    const r = await runPlan(p, codexCfg(dir), makeIo(spawn), { force: true });
    equal(r.summary.tasks.find((t) => t.id === "done").state, "quota");
    equal(readResult(p.resultsDir, "done").ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("quota: a redo leaf and its dependent never keep or report their old ok results", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory(() => ({ exit: 1, output: CODEX_QUOTA_JSONL }));
    const up = onCodex("up", dir), down = onCodex("down", dir, { after: ["up"] });
    const p = plan(dir, [up, down]);
    initResultsDir(p.resultsDir);
    for (const def of [up, down]) writeTaskResult(p.resultsDir, def, { ok: true, output: "done before" });
    const r = await runPlan(p, codexCfg(dir), makeIo(spawn), { redo: new Set(["up"]) });
    const state = Object.fromEntries(r.summary.tasks.map((t) => [t.id, t.state]));
    equal(spawn.calls.length, 1, JSON.stringify(state));
    equal(runLog(p).filter((l) => l.event === "kept-ok-on-quota").length, 0, "a redo leaf keeps nothing");
    ok(state.up !== "ok" && state.down !== "ok", JSON.stringify(state));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
