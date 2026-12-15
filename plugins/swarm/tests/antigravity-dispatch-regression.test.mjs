import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok, throws } from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAntigravityProviderAdapter } from "../src/antigravity.mjs";
import { createDefaultProviderRegistry } from "../src/providers.mjs";
import { defaultCodexProviderAdapter } from "../src/codex.mjs";
import { normalizeTasks } from "../src/manifest-normalize.mjs";
import { loadManifest } from "../src/manifest.mjs";
import { buildDispatch, createDispatchRegistry } from "../src/dispatch.mjs";
import { treeDirFor } from "../src/worktree.mjs";
import { runTask } from "../src/scheduler/run-task.mjs";
import { runPlan } from "../src/scheduler.mjs";
import { readRunLog } from "../src/runlog.mjs";
import { readResult } from "../src/results.mjs";
import { fakeSpawnFactory, makeIo } from "./helpers/fake-io.mjs";
import { fakeWorktree, usageEnv, codexReading } from "./helpers/scheduler-fixtures.mjs";

const root = process.cwd();
const resultsDir = join(root, "run");
const enoent = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };
const adapter = createAntigravityProviderAdapter({ executable: "/bin/agy", _readFileSync: enoent });
const providerRegistry = createDefaultProviderRegistry({
  codexAdapter: defaultCodexProviderAdapter,
  additionalProviders: [adapter],
});
const { runnerRegistry } = createDispatchRegistry({ providerRegistry });
const cfg = {
  allowedRoots: [root],
  providers: {
    claude: { enabled: true },
    codex: { enabled: true, path: "codex", allowedRoots: [root] },
    antigravity: { enabled: true, allowedRoots: [root] },
  },
};
const fixture = (name) => readFileSync(new URL(`./fixtures/antigravity/${name}`, import.meta.url), "utf8");

function normalized(patch = {}, config = cfg) {
  const errors = [];
  const [task] = normalizeTasks(
    [{ id: "leaf", provider: "antigravity", model: "gemini-4-hydrogen-low", prompt: "go", allowedTools: "Read", ...patch }],
    {
      cwd: root, resultsDir, cfg: config, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
      io: { stdout() {}, checkoutToplevel: () => root, mcpTools: () => [] }, providerRegistry,
    },
  );
  deepEqual(errors, []);
  task.cwd = treeDirFor(resultsDir, task.worktreeName, config);
  return task;
}

function execute(task, stdout, exit = 0, stderr = "") {
  const io = {
    env: {},
    now: Date.now,
    spawn() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      setTimeout(() => {
        if (stdout) child.stdout.emit("data", stdout);
        if (stderr) child.stderr.emit("data", stderr);
        child.emit("close", exit);
      }, 0);
      return child;
    },
  };
  return runTask(task, task.prompt, cfg, io, null, {}, { resultsDir, providerRegistry, runnerRegistry });
}

test("normalized Antigravity task dispatches and completes through runTask without stamping effort", async () => {
  const task = normalized();
  equal(task.effort, undefined);
  equal(task.worktreeName, "leaf");
  equal(buildDispatch(task, task.prompt, cfg, { providerRegistry, runnerRegistry }).runner, "antigravity");
  const result = await execute(task, fixture("print.stdout"), 0);
  equal(result.ok, true, result.output);
  equal(result.output.trim(), "PONG");
  equal(result.sessionId, "00000000-0000-4000-8000-000000000001");
});

test("authored effort on Antigravity primary is refused at normalize", () => {
  const errors = [];
  normalizeTasks(
    [{ id: "leaf", provider: "antigravity", model: "gemini-4-hydrogen-low", effort: "high", prompt: "go" }],
    {
      cwd: root, resultsDir, cfg, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
      io: { stdout() {}, checkoutToplevel: () => root, mcpTools: () => [] }, providerRegistry,
    },
  );
  match(errors.join("\n"), /effort/i);
});

test("runTask classifies unknown-model.stdout as unknown-model with model list stripped from output", async () => {
  const result = await execute(normalized(), fixture("unknown-model.stdout"), 1);
  equal(result.ok, false);
  equal(result.errorCode, "unknown-model");
  match(result.output, /invalid model selection/i);
  ok(!result.output.includes("Available models"), `model list leaked into output: ${result.output}`);
});

test("returns leaf binds --json-schema <path> including strict nullable schemas and validates cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-returns-"));
  try {
    const run = join(dir, "run");
    const returns = {
      type: "object",
      properties: { name: { type: "string" }, note: { type: "string" } },
      required: ["name"],
    };
    const task = normalized({ returns });
    let writtenSchema = null;
    const spawn = fakeSpawnFactory((call) => {
      const idx = call.args.indexOf("--json-schema");
      if (idx > -1) writtenSchema = JSON.parse(readFileSync(call.args[idx + 1], "utf8"));
      return { output: fixture("schema.stdout") };
    });
    const io = makeIo(spawn, { worktree: fakeWorktree([]) });
    await runPlan({ cwd: root, resultsDir: run, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
    const result = readResult(run, "leaf");
    equal(result.ok, true, result.output);
    // dropNullOptionals strips the strict-mode null for the optional `note` field.
    deepEqual(JSON.parse(result.output), { name: "apple" });
    equal(spawn.calls.length, 1);
    const schemaIdx = spawn.calls[0].args.indexOf("--json-schema");
    ok(schemaIdx > -1, `expected --json-schema in ${spawn.calls[0].args.join(" ")}`);
    ok(spawn.calls[0].args[schemaIdx + 1].endsWith(".json"));
    deepEqual(writtenSchema, {
      type: "object",
      additionalProperties: false,
      properties: { name: { type: "string" }, note: { type: ["string", "null"] } },
      required: ["name", "note"],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime quota fallback from Claude and Codex writers strips effort and dispatches Antigravity cleanly", async () => {
  const cases = [
    {
      name: "claude",
      primary: { id: "writer", provider: "claude", model: "claude-sonnet-5", effort: "high", allowedTools: "Read,Edit", prompt: "edit" },
      quotaOut: JSON.stringify({ type: "result", is_error: true, result: "You've hit your limit · resets 1pm" }) + "\n",
    },
    {
      name: "codex",
      primary: { id: "writer", provider: "codex", model: "gpt-5-codex", effort: "high", allowedTools: "Read,Edit", prompt: "edit" },
      quotaOut: JSON.stringify({ type: "error", message: "usage limit reached" }) + "\n",
    },
  ];
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), `agy-fb-${c.name}-`));
    try {
      const run = join(dir, "run");
      const errors = [];
      const [task] = normalizeTasks(
        [{ ...c.primary, fallbackProvider: "antigravity", fallbackModel: "gemini-4-neon-high" }],
        {
          cwd: root, resultsDir: run, cfg, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
          io: { stdout() {}, checkoutToplevel: () => root, mcpTools: () => [] }, providerRegistry,
        },
      );
      deepEqual(errors, [], `${c.name} normalize failed: ${errors.join("; ")}`);
      equal(task.effort, "high");
      equal(task.worktreeName, "writer");

      const spawn = fakeSpawnFactory((_call, i) => (
        i === 0 ? { code: 1, output: c.quotaOut } : { code: 0, output: fixture("print.stdout") }
      ));
      const io = makeIo(spawn, {
        env: usageEnv({ codex: codexReading() }),
        worktree: fakeWorktree([]),
      });
      await runPlan({ cwd: root, resultsDir: run, concurrency: 1, goal: "", tasks: [task] }, cfg, io, { providerRegistry, runnerRegistry });
      const result = JSON.parse(readFileSync(join(run, "results", "writer.json"), "utf8"));
      equal(result.ok, true, `${c.name}: ${result.output}`);
      equal(result.provider, "antigravity");
      equal(result.model, "gemini-4-neon-high");
      equal(spawn.calls.length, 2, `${c.name}: expected primary + fallback`);
      equal(spawn.calls[1].cmd, "/bin/agy");
      const log = readFileSync(join(run, "run.log"), "utf8");
      ok(log.includes('"event":"fallback"'), `${c.name}: expected fallback event in ${log}`);
      ok(!log.includes('"event":"fallback-rejected"'), `${c.name}: unexpected fallback-rejected in ${log}`);
      equal(readRunLog(log).tasks[0].provider, "antigravity");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("read-only primary with Antigravity fallback is refused at normalize", () => {
  const errors = [];
  normalizeTasks(
    [{
      id: "reader",
      provider: "claude",
      model: "claude-sonnet-5",
      allowedTools: "Read,Grep,Glob",
      prompt: "read",
      fallbackProvider: "antigravity",
      fallbackModel: "gemini-4-hydrogen-low",
    }],
    {
      cwd: root, resultsDir, cfg, defaultTimeoutMs: 1000, errors, label: (t) => t.id,
      io: { stdout() {}, checkoutToplevel: () => root, mcpTools: () => [] }, providerRegistry,
    },
  );
  match(errors.join("\n"), /read-only primary.*always-writer provider 'antigravity'/i);
});

function mcpFixture(run, read = readFileSync) {
  const dir = mkdtempSync(join(tmpdir(), "agy-mcp-"));
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  const localAdapter = createAntigravityProviderAdapter({ _home: home, _readFileSync: read, executable: "/bin/agy" });
  const localRegistry = createDefaultProviderRegistry({ additionalProviders: [localAdapter] });
  const localDispatch = createDispatchRegistry({ providerRegistry: localRegistry });
  const localCfg = { allowedRoots: [repo], providers: { antigravity: { enabled: true, allowedRoots: [repo] } }, mcp: { off: ["blender"] } };
  const raw = { id: "leaf", provider: "antigravity", model: "gemini-4-hydrogen-low", prompt: "go", allowedTools: "Read" };
  const io = { stdout() {}, repoToplevel: () => repo, checkoutToplevel: () => repo, mcpTools: () => [] };
  const normalize = () => {
    const errors = [];
    const [task] = normalizeTasks([raw], { cwd: repo, resultsDir: join(dir, "run"), cfg: localCfg, errors, label: (t) => t.id, io, providerRegistry: localRegistry });
    task.cwd = join(dir, "tree");
    return { task, errors };
  };
  const dispatch = (task) => buildDispatch(task, task.prompt, localCfg, { providerRegistry: localRegistry, runnerRegistry: localDispatch.runnerRegistry });
  try {
    run({ home, repo, dir, raw, cfg: localCfg, io, providerRegistry: localRegistry, normalize, dispatch });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("Antigravity MCP no overlap passes normalized dispatch and overlap refuses in home or repo", () => {
  mcpFixture(({ home, normalize, dispatch }) => {
    writeFileSync(join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { scout: {} } }));
    const { task, errors } = normalize();
    deepEqual(errors, []);
    equal(dispatch(task).runner, "antigravity");
  });
  for (const [scope, rel] of [["home", join(".gemini", "config", "mcp_config.json")], ["repo", join(".agents", "mcp_config.json")]]) {
    mcpFixture((f) => {
      const file = join(f[scope], rel);
      writeFileSync(file, JSON.stringify({ mcpServers: { blender: {} } }));
      const { task, errors } = f.normalize();
      match(errors.join("\n"), /blender/);
      throws(() => f.dispatch(task), (e) => e.message.includes(file) && e.message.includes("blender"));
    });
  }
  mcpFixture(({ home, dir, repo, raw, cfg: localCfg, io, providerRegistry: localRegistry }) => {
    const file = join(home, ".gemini", "config", "mcp_config.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { blender: {} } }));
    const manifest = join(dir, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ resultsDir: join(dir, "run"), tasks: [raw] }));
    throws(() => loadManifest(manifest, localCfg, repo, { io, providerRegistry: localRegistry }), (e) => e.message.includes(file) && e.message.includes("blender"));
  });
});
