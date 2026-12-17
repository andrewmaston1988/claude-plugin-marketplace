import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, throws } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorProviderAdapter } from "../src/cursor.mjs";
import { createDefaultProviderRegistry } from "../src/providers.mjs";
import { normalizeTasks } from "../src/manifest-normalize.mjs";
import { loadManifest } from "../src/manifest.mjs";
import { buildDispatch, createDispatchRegistry } from "../src/dispatch.mjs";
import { treeDirFor } from "../src/worktree.mjs";
import { runTask } from "../src/scheduler/run-task.mjs";
import { runPlan } from "../src/scheduler.mjs";
import { readResult } from "../src/results.mjs";
import { fakeSpawnFactory, makeIo } from "./helpers/fake-io.mjs";
import { fakeWorktree } from "./helpers/scheduler-fixtures.mjs";
import { existsSync } from "node:fs";

const root = process.cwd();
const resultsDir = join(root, "run");
const adapter = createCursorProviderAdapter({ executable: { node: "node", script: "agent.js" } });
const providerRegistry = createDefaultProviderRegistry({ additionalProviders: [adapter] });
const { runnerRegistry } = createDispatchRegistry({ providerRegistry });
const cfg = { allowedRoots: [root], providers: { cursor: { enabled: true, allowedRoots: [root] } } };
const fixture = (name, ext) => readFileSync(new URL(`./fixtures/cursor/${name}.${ext}`, import.meta.url), "utf8");
function normalized(patch = {}, config = cfg) {
  const errors = [];
  const [task] = normalizeTasks([{ id: "leaf", provider: "cursor", model: "grok-4.7-low", prompt: "go", allowedTools: "Read", ...patch }], {
    cwd: root, resultsDir, cfg: config, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
    io: { stdout() {}, checkoutToplevel: () => root, mcpTools: () => [] }, providerRegistry,
  });
  deepEqual(errors, []);
  task.cwd = treeDirFor(resultsDir, task.worktreeName, config);
  return task;
}
function dispatch(task, config = cfg) {
  return buildDispatch(task, task.prompt, config, { providerRegistry, runnerRegistry });
}
function execute(task, name, stderr = fixture(name, "stderr"), exit = Number(fixture(name, "exit"))) {
  const io = { env: {}, now: Date.now, spawn() {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    setTimeout(() => { child.stdout.emit("data", fixture(name, "stdout")); child.stderr.emit("data", stderr); child.emit("close", exit); }, 0);
    return child;
  } };
  return runTask(task, task.prompt, cfg, io, null, {}, { resultsDir, providerRegistry, runnerRegistry });
}

test("normalized Cursor output survives dispatch and runTask", async () => {
  const task = normalized();
  equal(dispatch(task).runner, "cursor");
  const result = await execute(task, "print");
  equal(result.ok, true, result.output);
  match(result.output, /\S/);
});

test("Cursor scheduler keeps the authored model after the display-model init", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-stamp-"));
  try {
    const run = join(dir, "run");
    const task = normalized();
    const parsed = await execute(task, "print");
    equal(parsed.realModel, null);
    const spawn = fakeSpawnFactory(() => ({ output: fixture("print", "stdout") }));
    const io = makeIo(spawn, { worktree: fakeWorktree([]) });
    await runPlan({ cwd: root, resultsDir: run, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
    const result = JSON.parse(readFileSync(join(run, "results", "leaf.json"), "utf8"));
    equal(result.ok, true, result.output);
    equal(result.model, "grok-4.7-low");
    equal(result.modelAlias, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Cursor schema retry resumes the same session and workspace with the schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-schema-"));
  try {
    const run = join(dir, "run");
    const returns = { type: "string", enum: ["OK"] };
    const task = normalized({ returns });
    const corrected = fixture("resume", "stdout").replace('"text":"OK"', '"text":"\\\"OK\\\""');
    const spawn = fakeSpawnFactory((_call, index) => ({ output: index === 0 ? fixture("print", "stdout") : corrected }));
    const io = makeIo(spawn, { worktree: fakeWorktree([]) });
    await runPlan({ cwd: root, resultsDir: run, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
    const result = readResult(run, "leaf");
    equal(result.ok, true, result.output);
    equal(result.output, '"OK"');
    equal(spawn.calls.length, 2);
    const [first, retry] = spawn.calls;
    equal(retry.args[retry.args.indexOf("--resume") + 1], "00000000-0000-4000-8000-000000000001");
    equal(retry.opts.cwd, first.opts.cwd);
    equal(retry.args[retry.args.indexOf("--workspace") + 1], first.args[first.args.indexOf("--workspace") + 1]);
    match(retry.args[retry.args.indexOf("-p") + 1], /output is not JSON/);
    equal(retry.args[retry.args.indexOf("-p") + 1].includes(JSON.stringify(returns)), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("normalized default effort dispatches but authored effort is refused", () => {
  equal(dispatch(normalized()).runner, "cursor");
  throws(() => dispatch(normalized({ effort: "high" })), /effort/i);
});

test("engine write root permits its tree and rejects a different root", async () => {
  const task = normalized({ allowedTools: "Read,Write" });
  const result = await execute(task, "write");
  equal(result.ok, true, result.output);
  const withOutput = normalized({ allowedTools: "Read,Write", outputDir: "out" });
  const outputResult = await execute(withOutput, "write");
  equal(outputResult.ok, true, outputResult.output);
  const refused = await execute({ ...withOutput, writeRoots: [{ kind: "directory", path: join(root, "other") }] }, "write");
  match(refused.output, /writeRoots/);
});

// The incident's exact symptom: a clean `result`, an answer, and a shell that refused
// the build and test programs the leaf needed. It must not come back ok.
test("a leaf whose shell refused a needed program fails with shell-refused and keeps its answer", async () => {
  const result = await execute(normalized(), "refused");
  equal(result.ok, false, result.output);
  equal(result.errorCode, "shell-refused");
  match(result.output, /leaf ended with a runner error: .*refused shell programs that never ran: cargo, npm/);
  match(result.output, /^leaf ended with a runner error: [^\n]*\nImplemented the server API\./,
    "the leaf's answer must follow the runner error, not the raw stream");
});

test("stderr classes override missing terminal through runTask", async () => {
  for (const [name, stderr, code] of [["badmodel", fixture("badmodel", "stderr"), "unknown-model"], ["untrusted", fixture("untrusted", "stderr"), "trust"], ["untrusted", "Authentication required", "login"]]) {
    const result = await execute(normalized(), name, stderr, 1);
    equal(result.errorCode, code, result.output);
    match(result.output, /runner error/i);
  }
});

test("verifier cannot name a Cursor writer's tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-role-"));
  try {
    const path = join(dir, "manifest.json");
    writeFileSync(path, JSON.stringify({ resultsDir: dir, tasks: [
      { id: "leaf", provider: "cursor", model: "grok-4.7-low", prompt: "go", allowedTools: "Read" },
      { id: "review", provider: "cursor", model: "grok-4.7-low", prompt: "review", role: "verifier", workspace: "leaf", allowedTools: "Read" },
    ] }));
    throws(() => loadManifest(path, cfg, root, { providerRegistry }), /writers' tree/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function mcpFixture(run, read = readFileSync) {
  const dir = mkdtempSync(join(tmpdir(), "cursor-mcp-"));
  const home = join(dir, "home"), repo = join(dir, "repo");
  mkdirSync(join(home, ".cursor"), { recursive: true });
  mkdirSync(join(repo, ".cursor"), { recursive: true });
  const adapter = createCursorProviderAdapter({ _home: home, _readFileSync: read, executable: { node: "node", script: "agent.js" } });
  const providerRegistry = createDefaultProviderRegistry({ additionalProviders: [adapter] });
  const { runnerRegistry } = createDispatchRegistry({ providerRegistry });
  const cfg = { allowedRoots: [repo], providers: { cursor: { enabled: true, allowedRoots: [repo] } }, mcp: { off: ["blender"] } };
  const raw = { id: "leaf", provider: "cursor", model: "grok-4.7-low", prompt: "go", allowedTools: "Read" };
  const io = { stdout() {}, repoToplevel: () => repo, checkoutToplevel: () => repo, mcpTools: () => [] };
  const normalize = () => {
    const errors = [];
    const [task] = normalizeTasks([raw], { cwd: repo, resultsDir: join(dir, "run"), cfg, errors, label: (t) => t.id, io, providerRegistry });
    task.cwd = join(dir, "tree");
    return { task, errors };
  };
  const dispatch = (task) => buildDispatch(task, task.prompt, cfg, { providerRegistry, runnerRegistry });
  try { run({ home, repo, dir, raw, cfg, io, providerRegistry, normalize, dispatch }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

test("Cursor MCP no overlap passes normalized dispatch", () => mcpFixture(({ home, normalize, dispatch }) => {
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { scout: {} } }));
  const { task, errors } = normalize();
  deepEqual(errors, []);
  equal(dispatch(task).runner, "cursor");
}));

for (const scope of ["home", "repo"]) {
  test(`Cursor MCP overlap in ${scope} refuses normalized dispatch`, () => mcpFixture((f) => {
    const file = join(f[scope], ".cursor", "mcp.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { blender: {} } }));
    const { task, errors } = f.normalize();
    match(errors.join("\n"), /blender/);
    throws(() => f.dispatch(task), (error) => error.message.includes(file) && error.message.includes("blender"));
  }));
}

test("Cursor malformed MCP config refuses normalized dispatch", () => mcpFixture(({ repo, normalize, dispatch }) => {
  const file = join(repo, ".cursor", "mcp.json");
  writeFileSync(file, "{");
  const { task, errors } = normalize();
  equal(errors.some((error) => error.includes(file)), true);
  throws(() => dispatch(task), (error) => error.message.includes(file));
}));

test("Cursor unreadable MCP config names the file", () => mcpFixture(({ home, normalize, dispatch }) => {
  const file = join(home, ".cursor", "mcp.json");
  const { task, errors } = normalize();
  equal(errors.some((error) => error.includes(file)), true);
  throws(() => dispatch(task), (error) => error.message.includes(file));
}, () => { throw Object.assign(new Error("access denied"), { code: "EACCES" }); }));

test("manifest validation reports Cursor MCP overlap", () => mcpFixture(({ home, dir, repo, raw, cfg, io, providerRegistry }) => {
  const file = join(home, ".cursor", "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: { blender: {} } }));
  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ resultsDir: join(dir, "run"), tasks: [raw] }));
  throws(() => loadManifest(manifest, cfg, repo, { io, providerRegistry }), (error) => error.message.includes(file) && error.message.includes("blender"));
}));

// launch.mjs drops effort when the fallback target folds effort into its model id;
// without that, Cursor refuses the authored effort and the fallback is rejected.
test("a quota fallback onto Cursor dispatches without the source leaf's effort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-fallback-"));
  try {
    const run = join(dir, "run");
    const task = normalized({ provider: "claude", model: "claude-haiku-4-5-20251001", effort: "high", allowedTools: "Read,Write", fallbackProvider: "cursor", fallbackModel: "grok-4.7-low" });
    const spawn = fakeSpawnFactory((_call, index) => (index === 0 ? { exit: 1, output: "Claude AI usage limit reached|1751210400" } : { output: fixture("print", "stdout") }));
    const io = makeIo(spawn, { worktree: fakeWorktree([]) });
    await runPlan({ cwd: root, resultsDir: run, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
    const log = readFileSync(join(run, "run.log"), "utf8");
    match(log, /"event":"fallback"/);
    equal(spawn.calls.length, 2);
    const result = JSON.parse(readFileSync(join(run, "results", "leaf.json"), "utf8"));
    equal(result.ok, true, result.output);
    equal(result.provider, "cursor");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Cursor leaf that hits its usage limit switches to its fallbackModel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-quota-fallback-"));
  try {
    const run = join(dir, "run");
    const task = normalized({ fallbackProvider: "claude", fallbackModel: "claude-haiku-4-5-20251001" });
    const quota = "ConnectError: [resource_exhausted] You've hit your usage limit (FREE_USER_USAGE_LIMIT)";
    const spawn = fakeSpawnFactory((_call, index) => (index === 0 ? { exit: 1, output: quota } : { output: "done" }));
    const io = makeIo(spawn, { worktree: fakeWorktree([]) });
    await runPlan({ cwd: root, resultsDir: run, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
    const fallback = readFileSync(join(run, "run.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.event === "fallback");
    deepEqual({ from: fallback?.fromProvider, to: fallback?.toProvider }, { from: "cursor", to: "claude" });
    equal(spawn.calls.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The leaf guard reaches a Cursor leaf through a per-tree hooks file; it must be gone
// before collect, and a hooks file the repo already had must come back byte-for-byte.
function treeRun(dir, seen) {
  const tree = { allowedRoots: [dir], providers: { cursor: { enabled: true, allowedRoots: [dir] } } };
  const task = { ...normalized(), cwd: dir, originalCwd: dir };
  const hooks = join(dir, ".cursor", "hooks.json");
  const io = { env: {}, now: Date.now, spawn() {
    seen.during = existsSync(hooks) ? readFileSync(hooks, "utf8") : null;
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    setTimeout(() => { child.stdout.emit("data", fixture("print", "stdout")); child.emit("close", 0); }, 0);
    return child;
  } };
  return runTask(task, task.prompt, tree, io, null, {}, { resultsDir: join(dir, "run"), providerRegistry, runnerRegistry });
}

test("a Cursor leaf runs with a per-tree hooks file that is gone after the run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-hooks-"));
  try {
    const seen = {};
    const result = await treeRun(dir, seen);
    equal(result.ok, true, result.output);
    match(JSON.parse(seen.during).hooks.beforeShellExecution[0].command, /swarm-hook\.cmd.*PreToolUse deny cursor hooks\/leaf-guard\.mjs/);
    equal(existsSync(join(dir, ".cursor")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a tracked .cursor/hooks.json keeps its entries during the run and is restored byte-for-byte", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cursor-hooks-"));
  try {
    mkdirSync(join(dir, ".cursor"));
    const original = '{ "version": 1, "hooks": { "beforeShellExecution": [ { "command": "./mine.sh" } ] } }\r\n';
    writeFileSync(join(dir, ".cursor", "hooks.json"), original);
    const seen = {};
    await treeRun(dir, seen);
    const during = JSON.parse(seen.during).hooks.beforeShellExecution.map((h) => h.command);
    equal(during[0], "./mine.sh");
    match(during[1], /swarm-hook\.cmd.*PreToolUse deny cursor hooks\/leaf-guard\.mjs/);
    equal(readFileSync(join(dir, ".cursor", "hooks.json"), "utf8"), original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
