// The commit gate's scope and its run.log trail: only leaves that can edit files by
// their runner's own mechanism are judged, an unmeasurable tree counts as dirty, and
// a failure says why in run.log.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlan } from "../src/scheduler.mjs";
import { readResult } from "../src/results.mjs";
import { treeDirFor } from "../src/worktree.mjs";
import { normalizeTasks } from "../src/manifest-normalize.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { createAntigravityProviderAdapter } from "../src/antigravity.mjs";
import { createDefaultProviderRegistry } from "../src/providers.mjs";
import { CFG, tmp, task, plan, fakeSpawnFactory, makeIo, sentPrompt, streamOut, usageEnv, codexReading } from "./helpers/scheduler-fixtures.mjs";

const worktreeWith = (uncommitted, collects = []) => ({
  prepareIsolation: (t, cfg, resultsDir) => ({ path: treeDirFor(resultsDir, "impl", cfg), branch: "swarm/impl", name: "impl", head: "h", repo: resultsDir, reused: false }),
  collect: (t, cfg, wt) => {
    collects.push(t.id);
    return { kept: true, branch: wt.branch, path: wt.path, diffstat: "1 file changed", uncommitted };
  },
});

const runLog = (resultsDir) => readFileSync(join(resultsDir, "run.log"), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("an UNCOMMITTED_WORK failure carries its reason in the run.log state line", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "still editing" : "answer", "sess-note") }));
    const io = makeIo(spawn, { worktree: worktreeWith({ files: 2, commitsAhead: 1 }) });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,Edit,Bash" })]);
    await runPlan(p, CFG, io);
    const failed = runLog(p.resultsDir).find((e) => e.id === "impl" && e.state === "failed");
    ok(failed, "a failed state line is logged");
    equal(failed.note, "uncommitted: 2 files");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a writer that reverts its edits at the commit re-ask fails, never passes with no commit", async () => {
  const dir = tmp();
  try {
    const states = [{ files: 9, commitsAhead: 0 }, { files: 0, commitsAhead: 0 }];
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "reverted the files" : "answer", "sess-revert") }));
    const wt = worktreeWith(null);
    let n = 0;
    const io = makeIo(spawn, { worktree: { ...wt, collect: (t, cfg, w) => ({ ...wt.collect(t, cfg, w), uncommitted: states[Math.min(n++, 1)] }) } });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,Edit,Bash" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "failed", "a clean tree with no commit lost the work");
    equal(spawn.calls.length, 2, "one commit re-ask before failing");
    ok(!/revert it/.test(sentPrompt(spawn.calls[1])), "the re-ask no longer offers reverting");
    const result = readResult(p.resultsDir, "impl");
    equal(result.errorCode, "UNCOMMITTED_WORK");
    ok(/reverted/.test(result.output), result.output);
    equal(runLog(p.resultsDir).find((e) => e.id === "impl" && e.state === "failed").note, "reverted: no commit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a writer that commits at the re-ask, then tidies the rest, passes", async () => {
  const dir = tmp();
  try {
    const states = [{ files: 3, commitsAhead: 0 }, { files: 0, commitsAhead: 1 }];
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "committed" : "answer", "sess-commit") }));
    const wt = worktreeWith(null);
    let n = 0;
    const io = makeIo(spawn, { worktree: { ...wt, collect: (t, cfg, w) => ({ ...wt.collect(t, cfg, w), uncommitted: states[Math.min(n++, 1)] }) } });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,Edit,Bash" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unmeasurable tree is treated as dirty: re-asked, then failed saying it could not be measured", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "done" : "answer", "sess-unmeasured") }));
    const io = makeIo(spawn, { worktree: worktreeWith({ files: null, commitsAhead: 0 }) });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,Edit,Bash" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "failed", "git could not answer, so the leaf cannot pass");
    equal(spawn.calls.length, 2, "one commit re-ask before failing");
    const result = readResult(p.resultsDir, "impl");
    equal(result.errorCode, "UNCOMMITTED_WORK");
    ok(/could not be measured/.test(result.output), result.output);
    ok(/could not be measured/.test(sentPrompt(spawn.calls[1])), sentPrompt(spawn.calls[1]));
    const failed = runLog(p.resultsDir).find((e) => e.id === "impl" && e.state === "failed");
    equal(failed.note, "uncommitted: tree could not be measured");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The commit gate cannot verify anything about a tree its first `git status` could not measure,
// so a re-ask that ends clean with nothing committed is an unverified transition: the work may
// have been stashed or committed elsewhere. It is failed, and never worded as a proven revert.
test("a re-asked writer ending clean with no commit after an unmeasurable status fails as unverified", async () => {
  const dir = tmp();
  try {
    const states = [{ files: null, commitsAhead: 0 }, { files: 0, commitsAhead: 0 }];
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "tidied" : "answer", "sess-unverified") }));
    const wt = worktreeWith(null);
    let n = 0;
    const io = makeIo(spawn, { worktree: { ...wt, collect: (t, cfg, w) => ({ ...wt.collect(t, cfg, w), uncommitted: states[Math.min(n++, 1)] }) } });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,Edit,Bash" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "failed", "an unmeasurable first status proves nothing about the tree's work");
    equal(spawn.calls.length, 2, "one commit re-ask before failing");
    const result = readResult(p.resultsDir, "impl");
    equal(result.errorCode, "UNCOMMITTED_WORK");
    ok(/no commit/.test(result.output), result.output, "the observed commit state is reported");
    ok(!/revert/i.test(result.output), `must not claim a definite revert: ${result.output}`);
    equal(runLog(p.resultsDir).find((e) => e.id === "impl" && e.state === "failed").note, "unverified: no commit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Bash-only leaf with uncommitted files is never re-asked or failed", async () => {
  const dir = tmp();
  const collects = [];
  try {
    const spawn = fakeSpawnFactory(() => ({ output: streamOut("verdict", "sess-bash") }));
    const io = makeIo(spawn, { worktree: worktreeWith({ files: 1, commitsAhead: 0 }, collects) });
    const p = plan(dir, [task("verify", { worktreeName: "impl", allowedTools: "Read,Grep,Bash" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "ok");
    equal(spawn.calls.length, 1, "no commit re-ask");
    equal(collects.length, 1, "collected once, as before the gate existed");
    const result = readResult(p.resultsDir, "verify");
    equal(result.errorCode, undefined);
    equal(result.uncommitted, undefined);
    equal(r.worktreesKept[0].uncommitted, undefined, "its kept tree is listed exactly as before");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Write-only leaf is gated like an Edit leaf", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "done" : "answer", "sess-write") }));
    const io = makeIo(spawn, { worktree: worktreeWith({ files: 1, commitsAhead: 0 }) });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,Write" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "failed");
    equal(spawn.calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a NotebookEdit leaf is gated like an Edit leaf", async () => {
  const dir = tmp();
  try {
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "done" : "answer", "sess-nb") }));
    const io = makeIo(spawn, { worktree: worktreeWith({ files: 1, commitsAhead: 0 }) });
    const p = plan(dir, [task("impl", { worktreeName: "impl", allowedTools: "Read,NotebookEdit" })]);
    const r = await runPlan(p, CFG, io);
    equal(r.summary.tasks[0].state, "failed");
    equal(spawn.calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Codex edits through apply_patch and its shell under workspace-write, so its sandbox
// — not its tool names — says whether it is an editor.
const codexStream = (text) => [
  JSON.stringify({ type: "thread.started", thread_id: "thread-gate" }),
  JSON.stringify({ type: "response.output_text.delta", delta: text }),
  JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 1 } } }),
].join("\n") + "\n";

async function runCodexLeaf(dir, over, uncommitted) {
  const cwd = tmpdir();
  const cfg = { providers: { claude: { enabled: true }, ollama: { enabled: true, allowedRoots: [] }, codex: { enabled: true, path: "codex", allowedRoots: [cwd] } }, timeoutMs: 600000 };
  const spawn = fakeSpawnFactory((call, i) => ({ output: codexStream(i ? "committed" : "answer") }));
  const io = makeIo(spawn, { env: usageEnv({ codex: codexReading() }), worktree: worktreeWith(uncommitted) });
  const p = plan(dir, [task("impl", { model: "gpt-5-codex", provider: "codex", cwd, originalCwd: cwd, worktreeName: "impl", ...over })], { concurrency: 1 });
  const r = await runPlan(p, cfg, io);
  return { r, spawn, p };
}

test("a Codex leaf under workspace-write is judged even holding only Bash", async () => {
  const dir = tmp();
  try {
    const { r, spawn, p } = await runCodexLeaf(dir, { allowedTools: "Read,Grep,Glob,Bash" }, { files: 2, commitsAhead: 0 });
    equal(r.summary.tasks[0].state, "failed");
    equal(spawn.calls.length, 2, "one commit re-ask before failing");
    equal(readResult(p.resultsDir, "impl").errorCode, "UNCOMMITTED_WORK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Codex leaf on an explicit read-only sandbox is not judged, whatever its tool names", async () => {
  const dir = tmp();
  try {
    const { r, spawn } = await runCodexLeaf(dir, { allowedTools: "Read,Edit", sandbox: "read-only" }, { files: 2, commitsAhead: 0 });
    equal(r.summary.tasks[0].state, "ok");
    equal(spawn.calls.length, 1, "no commit re-ask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The writer-tree rows. A runner declares its own edit answer (`canEditFiles`); the
// fixture stands in for a Cursor-style runner, which edits under every tool set, so
// its leaves must get a tree and be judged even when their tools name no write tool.
const WRITER = "wfix";
const taskLabel = (t) => `task '${t.id}'`;

// `canEdit` undefined models a runner that says nothing — today's Claude/Codex shape.
function writerRegistry(canEdit) {
  const runner = {
    id: WRITER,
    buildInvocation: (task, prompt) => ({ argv: ["wfix-cli", prompt], env: {}, parser: "claude" }),
  };
  if (canEdit !== undefined) runner.canEditFiles = () => canEdit;
  return defaultProviderRegistry({
    additionalProviders: [{
      id: WRITER,
      runnerId: WRITER,
      runner,
      enabled: (config = {}) => config.providers?.[WRITER]?.enabled === true,
      validateTask: () => [],
      capabilities: {},
    }],
  });
}

const writerCfg = (dir) => ({
  providers: { claude: { enabled: true, allowedRoots: [dir] }, [WRITER]: { enabled: true, allowedRoots: [dir] } },
  timeoutMs: 600000,
});

test("a runner that says it edits files gets a tree even though its tools name no write tool", async () => {
  const dir = tmp();
  const prepared = [];
  try {
    const spawn = fakeSpawnFactory((call, i) => ({ output: streamOut(i ? "committed" : "answer", "sess-wfix") }));
    const wt = worktreeWith({ files: 1, commitsAhead: 0 });
    const worktree = {
      ...wt,
      prepareIsolation: (t, cfg, resultsDir) => { prepared.push(t.id); return wt.prepareIsolation(t, cfg, resultsDir); },
    };
    const io = makeIo(spawn, { worktree });
    const p = plan(dir, [task("impl", { provider: WRITER, cwd: dir, model: "fixture-model", allowedTools: "Read,Grep,Glob" })], { concurrency: 1 });
    const r = await runPlan(p, writerCfg(dir), io, { providerRegistry: writerRegistry(true) });
    deepEqual(prepared, ["impl"], "the leaf's tree is cut although it names no write tool");
    equal(r.summary.tasks[0].state, "failed", "its uncommitted edits are judged");
    equal(spawn.calls.length, 2, "one commit re-ask before failing");
    equal(readResult(p.resultsDir, "impl").errorCode, "UNCOMMITTED_WORK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runner that says it cannot edit files keeps the tool-name rule: a read-only leaf gets no tree", async () => {
  const dir = tmp();
  const prepared = [];
  try {
    const spawn = fakeSpawnFactory(() => ({ output: streamOut("verdict", "sess-wread") }));
    const wt = worktreeWith({ files: 1, commitsAhead: 0 });
    const worktree = {
      ...wt,
      prepareIsolation: (t, cfg, resultsDir) => { prepared.push(t.id); return wt.prepareIsolation(t, cfg, resultsDir); },
    };
    const io = makeIo(spawn, { worktree });
    const p = plan(dir, [task("verify", { provider: WRITER, cwd: dir, model: "fixture-model", allowedTools: "Read,Grep,Glob" })]);
    const r = await runPlan(p, writerCfg(dir), io, { providerRegistry: writerRegistry(false) });
    deepEqual(prepared, [], "no tree is cut for a reader");
    equal(r.summary.tasks[0].state, "ok");
    equal(spawn.calls.length, 1, "no commit re-ask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runner that answers nothing about editing is judged by its tools, as Claude is", async () => {
  const dir = tmp();
  const prepared = [];
  try {
    const spawn = fakeSpawnFactory(() => ({ output: streamOut("verdict", "sess-wsilent") }));
    const wt = worktreeWith({ files: 1, commitsAhead: 0 });
    const worktree = {
      ...wt,
      prepareIsolation: (t, cfg, resultsDir) => { prepared.push(t.id); return wt.prepareIsolation(t, cfg, resultsDir); },
    };
    const io = makeIo(spawn, { worktree });
    const p = plan(dir, [task("verify", { provider: WRITER, cwd: dir, model: "fixture-model", allowedTools: "Read,Grep,Glob" })]);
    const r = await runPlan(p, writerCfg(dir), io, { providerRegistry: writerRegistry(undefined) });
    deepEqual(prepared, []);
    equal(r.summary.tasks[0].state, "ok");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an editing leaf is cut a tree inside its repo, never read in the live checkout", () => {
  const dir = tmp();
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    spawnSync("git", ["add", "."], { cwd: dir, windowsHide: true });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
    const errors = [];
    const [t] = normalizeTasks([{ id: "impl", provider: WRITER, model: "fixture-model", prompt: "edit", allowedTools: "Read,Grep,Glob" }], {
      cwd: dir, resultsDir: dir, cfg: writerCfg(dir), defaultTimeoutMs: 1000, errors, label: taskLabel,
      io: { stdout: () => {}, checkoutToplevel: () => dir }, providerRegistry: writerRegistry(true),
    });
    deepEqual(errors, [], errors.join("\n"));
    equal(t.worktreeName, "impl", "the tree is the leaf's own, though its tools name no write tool");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an editing leaf with no repo to cut its tree from is refused at validate, not run in place", () => {
  const dir = tmp();
  try {
    const errors = [];
    normalizeTasks([{ id: "impl", provider: WRITER, model: "fixture-model", prompt: "edit", allowedTools: "Read,Grep,Glob" }], {
      cwd: dir, resultsDir: dir, cfg: writerCfg(dir), defaultTimeoutMs: 1000, errors, label: taskLabel,
      io: { stdout: () => {}, checkoutToplevel: () => null }, providerRegistry: writerRegistry(true),
    });
    ok(errors.some((e) => e.includes("cannot get a worktree")), errors.join("\n") || "no refusal raised");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude's read-only leaf still gets no tree and no refusal, whatever the writer registry says", () => {
  const dir = tmp();
  try {
    const errors = [];
    const [t] = normalizeTasks([{ id: "verify", provider: "claude", model: "claude-haiku-4-5-20251001", prompt: "read", allowedTools: "Read,Grep,Glob" }], {
      cwd: dir, resultsDir: dir, cfg: writerCfg(dir), defaultTimeoutMs: 1000, errors, label: taskLabel,
      io: { stdout: () => {}, checkoutToplevel: () => null }, providerRegistry: writerRegistry(true),
    });
    deepEqual(errors, [], errors.join("\n"));
    equal(t.worktreeName, undefined, "a reader owns no tree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity leaves always get a worktree and are judged by the commit gate even with Read-only tools", async () => {
  const dir = tmp();
  const prepared = [];
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
    writeFileSync(join(dir, "seed.txt"), "seed\n");
    spawnSync("git", ["add", "."], { cwd: dir, windowsHide: true });
    spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir, windowsHide: true });
    const adapter = createAntigravityProviderAdapter({ executable: "/bin/agy" });
    const reg = createDefaultProviderRegistry({ additionalProviders: [adapter] });
    const cfg = { providers: { antigravity: { enabled: true, allowedRoots: [dir] } }, timeoutMs: 600000 };
    const errors = [];
    const [t] = normalizeTasks([{ id: "impl", provider: "antigravity", model: "gemini-4-hydrogen-low", prompt: "inspect", allowedTools: "Read,Grep,Glob" }], {
      cwd: dir, resultsDir: dir, cfg, defaultTimeoutMs: 1000, errors, label: taskLabel,
      io: { stdout: () => {}, checkoutToplevel: () => dir, mcpTools: () => [] }, providerRegistry: reg,
    });
    deepEqual(errors, [], errors.join("\n"));
    equal(t.worktreeName, "impl");

    const printOut = readFileSync(new URL("./fixtures/antigravity/print.stdout", import.meta.url), "utf8");
    const spawn = fakeSpawnFactory(() => ({ output: printOut }));
    const wt = worktreeWith({ files: 1, commitsAhead: 0 });
    const worktree = {
      ...wt,
      prepareIsolation: (lt, lc, lr) => { prepared.push(lt.id); return wt.prepareIsolation(lt, lc, lr); },
    };
    const p = plan(dir, [t], { concurrency: 1 });
    const r = await runPlan(p, cfg, makeIo(spawn, { worktree }), { providerRegistry: reg });
    deepEqual(prepared, ["impl"]);
    equal(r.summary.tasks[0].state, "failed");
    equal(spawn.calls.length, 2, "one commit re-ask before failing");
    equal(readResult(p.resultsDir, "impl").errorCode, "UNCOMMITTED_WORK");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
