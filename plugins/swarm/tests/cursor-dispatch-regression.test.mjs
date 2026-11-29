import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, throws } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCursorProviderAdapter } from "../src/cursor.mjs";
import { createDefaultProviderRegistry } from "../src/providers.mjs";
import { normalizeTasks } from "../src/manifest-normalize.mjs";
import { loadManifest } from "../src/manifest.mjs";
import { buildDispatch, createDispatchRegistry } from "../src/dispatch.mjs";
import { treeDirFor } from "../src/worktree.mjs";
import { runTask } from "../src/scheduler/run-task.mjs";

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

test("normalized machine MCP off refuses dispatch", () => {
  const config = { ...cfg, mcp: { off: ["blender"] } };
  const task = normalized({}, config);
  deepEqual(task.mcpOff, ["blender"]);
  throws(() => dispatch(task, config), /MCP/i);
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
