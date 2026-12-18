import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { fixtureRegistry, FIXTURE_MODEL } from "./fixtures/fourth-provider.mjs";
import { createProviderRegistry } from "../src/providers.mjs";
import { providerUsageSnapshot } from "../src/contracts.mjs";
import { defaultProviderRegistry } from "../src/default-providers.mjs";
import { refreshRoster, readRosterEnvelope, rosterModels, writeRosterEntry } from "../src/roster.mjs";
import { loadManifest, effectivePlanDoc } from "../src/manifest.mjs";
import { buildDispatch, createDispatchRegistry } from "../src/dispatch.mjs";
import { runPlan } from "../src/scheduler.mjs";
import { makeIo, fakeSpawnFactory } from "./helpers/fake-io.mjs";
import { readCachedUsage } from "../src/usage.mjs";
import { cmdModels, cmdUsage, readProviderUsage } from "../scripts/swarm.mjs";
import { runCliInProcess } from "./helpers/cli.mjs";
import { readRunLog } from "../src/runlog.mjs";
import { readResult, readSummary } from "../src/results.mjs";
import { buildSnapshot, createServer } from "./helpers/serve-rust-bridge.mjs";
import { refreshStubs } from "./helpers/serve-fixture.mjs";
import { costView } from "../src/cost-view.mjs";
import { identityLabel } from "../statusline/swarm-statusline.mjs";
import { buildCursorArgs } from "../src/cursor.mjs";
import { parseCursorStream } from "../src/cursor-stream.mjs";
import { buildAntigravityArgs } from "../src/antigravity.mjs";
import { parseAntigravityStream } from "../src/antigravity-stream.mjs";
import { createRunnerParser } from "../src/stream.mjs";

function config(root) {
  return {
    providers: {
      claude: { enabled: true },
      ollama: { enabled: false, allowedRoots: [] },
      codex: { enabled: false, allowedRoots: [] },
      fixture: { enabled: true, allowedRoots: [root] },
    },
    concurrency: 1,
  };
}

function getJson(server, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.address().port, path }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
        catch (error) { reject(error); }
      });
    }).on("error", reject);
  });
}

test("a fourth provider crosses discovery, usage, manifest, scheduler, persistence, grading, CLI, and UI consumers", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-fourth-provider-"));
  const root = join(home, "repo");
  mkdirSync(root, { recursive: true });
  // Runs are filed under the dispatching repo's toplevel, so a non-repo cwd is refused.
  spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  // A default read-only leaf snapshots its repo, and a commit-less repo cannot be snapshotted.
  writeFileSync(join(root, "seed.txt"), "seed");
  spawnSync("git", ["add", "."], { cwd: root, windowsHide: true });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: root, windowsHide: true });
  const manifest = join(root, "manifest.json");
  // loadManifest takes no env, so without an explicit resultsDir the run home
  // resolves against the real ~/.swarm.
  writeFileSync(manifest, JSON.stringify({ resultsDir: join(home, "run"), tasks: [{ id: "inspect", provider: "fixture", model: FIXTURE_MODEL, prompt: "inspect" }] }));
  const cfg = config(root);
  // HOME too, not just SWARM_HOME: the claude adapter's discoverModels reads
  // ~/.claude/cache/model-catalog, so a real one would add rows this roster asserts against.
  const env = { ...process.env, SWARM_HOME: home, HOME: home, USERPROFILE: home };
  const registry = fixtureRegistry();
  try {
    const refreshed = await refreshRoster({ config: cfg, env, registry, force: true });
    deepEqual(rosterModels(readRosterEnvelope(env).providers), refreshed.models);
    equal(refreshed.models[0].provider, "fixture");

    const plan = loadManifest(manifest, cfg, root, { providerRegistry: registry, cache: refreshed.models });
    equal(plan.tasks[0].provider, "fixture");
    equal(effectivePlanDoc(plan).tasks[0].provider, "fixture");

    const dispatch = createDispatchRegistry({ providerRegistry: registry });
    const invocation = buildDispatch(plan.tasks[0], plan.tasks[0].prompt, cfg, {
      providerRegistry: registry,
      runnerRegistry: dispatch.runnerRegistry,
      cache: refreshed.models,
    });
    equal(invocation.provider, "fixture");
    equal(invocation.runner, "fixture");

    const usage = await readCachedUsage(cfg, { providerRegistry: registry, env });
    equal(usage.find((row) => row.provider === "fixture").state, "ok");
    // The claude adapter reads live here too; keep the read hermetic — the
    // fixture row is what this assertion is about.
    const liveUsage = await readProviderUsage(cfg, { registry, env, fetchImpl: async () => { throw new Error("no network in tests"); } });
    deepEqual(liveUsage.errors, {});
    equal(liveUsage.usages.find((row) => row.provider === "fixture").state, "ok");

    const spawn = fakeSpawnFactory(() => ({ output: "fixture output" }));
    const run = await runPlan(plan, cfg, makeIo(spawn, { env }), {
      providerRegistry: registry,
      runnerRegistry: dispatch.runnerRegistry,
    });
    equal(run.summary.tasks.find((row) => row.id === "inspect").state, "ok");
    equal(spawn.calls[0].cmd, "fixture-runner");
    equal(readResult(plan.resultsDir, "inspect").provider, "fixture");
    equal(readResult(plan.resultsDir, "inspect").runner, "fixture");
    equal(readSummary(plan.resultsDir).tasks[0].provider, "fixture");

    const parsed = readRunLog(readFileSync(join(plan.resultsDir, "run.log"), "utf8"));
    equal(parsed.tasks[0].provider, "fixture");
    // The bar labels by model alone; line 110 is where the provider must still cross.
    equal(identityLabel(parsed.tasks[0]), FIXTURE_MODEL);

    const modelLines = [];
    equal(await cmdModels([], { cfg, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => modelLines.push(line) }), 0);
    ok(modelLines.some((line) => line.includes(FIXTURE_MODEL)), modelLines.join("\n"));

    const usageLines = [];
    equal(await cmdUsage([], {
      cfg, env, registry, fetchImpl: async () => ({ ok: true }), quotaCheck: async () => null,
      write: (line) => usageLines.push(line),
    }), 0);
    ok(usageLines.some((line) => line.includes("fixture weekly")), usageLines.join("\n"));

    const init = await runCliInProcess(["grade", "--init", plan.resultsDir], { cwd: root, env });
    equal(init.status, 0, init.stderr);
    const gradesPath = join(plan.resultsDir, "grades.json");
    const grades = JSON.parse(readFileSync(gradesPath, "utf8"));
    grades.session = "provider-surface-test";
    for (const row of grades.rows) {
      row.domain = "node";
      row.outcome = "completed";
      // The skeleton's task placeholder is refused untouched (grade-fields.checkTask);
      // deleting the field is the decision the refusal names.
      delete row.task;
      row.grades = Object.fromEntries(Object.keys(row.grades).map((key) => [key, 8]));
    }
    writeFileSync(gradesPath, JSON.stringify(grades, null, 2) + "\n");
    const landed = await runCliInProcess(["grade", "--file", gradesPath], { cwd: root, env });
    equal(landed.status, 0, landed.stderr);
    const scoreRows = readFileSync(join(home, "model-scores.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line));
    ok(scoreRows.some((row) => row.provider === "fixture" && row.model === FIXTURE_MODEL));

    const perf = costView([
      { provider: "fixture", model: FIXTURE_MODEL, domain: "node", outcome: "completed", grades: { adherence: 8, handoff: 8, truthfulness: 8, depth: 8 } },
    ], [{ provider: "fixture", model: FIXTURE_MODEL, costDomain: "fixture:rate", mult: 1, requests: 1, measuredRequests: 1, weeks: 1, measuredWeeks: 1 }]);
    equal(perf.sections[0].provider, "fixture");

    const snapshot = buildSnapshot(home, new Map(), {
      _listRuns: () => [{ dir: join(home, "run"), project: "repo", name: "run", active: true, aborted: false, stopped: false, mtimeMs: 1 }],
      _readRun: () => ({ startedMs: 1, finishedMs: null, tasks: [{ provider: "fixture", model: FIXTURE_MODEL, tokens: { input: 3, output: 2 } }], waves: [], totals: { byState: { running: 1 } }, digestPath: null, reportPath: null }),
    });
    deepEqual(snapshot.rows[0].providers, ["fixture"]);
    equal(snapshot.rows[0].providerTokens.fixture, 5);

    const page = readFileSync(new URL("../src/serve/page.html", import.meta.url), "utf8");
    ok(page.includes("providerTokens") && page.includes("identityName"), "page consumes provider identity and token projections");

    const runDir = join(home, "output", "repo", "run");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "run.log"), [
      JSON.stringify({ ts: new Date().toISOString(), event: "run-start", pid: process.pid, tasks: [{ id: "a", provider: "fixture", model: FIXTURE_MODEL }] }),
      JSON.stringify({ ts: new Date().toISOString(), id: "a", state: "running", tokens: { input: 3, output: 2 } }),
    ].join("\n") + "\n");
    const server = createServer({ tls: null,
      home,
      cfg: { ...cfg, grading: { enabled: true }, dashboard: { port: 0, bind: "127.0.0.1", token: null } },
      ...refreshStubs,
    });
    try {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const runs = await getJson(server, "/api/runs");
      equal(runs.status, 200);
      deepEqual(runs.body.runs[0].providers, ["fixture"]);
      const serverPerf = await getJson(server, "/api/perf");
      equal(serverPerf.status, 200);
      equal(serverPerf.body.views.reliability[0].providers[0], "fixture");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// The provider owns buildInvocation and its runner is registered from the
// provider, so a fourth provider needs no edit to dispatch.mjs.
test("a provider that owns buildInvocation dispatches and registers its runner with no dispatch.mjs edit", () => {
  const selfrun = {
    id: "selfrun",
    runnerId: "selfrun",
    enabled: (config = {}) => config.providers?.selfrun?.enabled === true,
    validateTask: () => [],
    buildInvocation: (task, prompt) => ({ argv: ["selfrun-cli", "--model", task.model, prompt], env: {}, parser: "claude" }),
    capabilities: {},
  };
  const registry = defaultProviderRegistry({ additionalProviders: [selfrun] });
  const cfg = { providers: { selfrun: { enabled: true, allowedRoots: [tmpdir()] } } };
  const dispatch = createDispatchRegistry({ providerRegistry: registry });
  ok(dispatch.runnerRegistry.get("selfrun"), "the provider's runner is in the registry");
  const invocation = buildDispatch({ provider: "selfrun", model: "selfrun-model", cwd: tmpdir() }, "hi", cfg, {
    providerRegistry: registry,
    runnerRegistry: dispatch.runnerRegistry,
  });
  equal(invocation.provider, "selfrun");
  equal(invocation.runner, "selfrun");
  deepEqual(invocation.argv, ["selfrun-cli", "--model", "selfrun-model", "hi"]);
});

test("CLI roster hides disabled/denylisted cached providers", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-fourth-provider-roster-"));
  const root = join(home, "repo");
  mkdirSync(root, { recursive: true });
  // HOME too, not just SWARM_HOME: the claude adapter's discoverModels reads
  // ~/.claude/cache/model-catalog, so a real one would add rows this roster asserts against.
  const env = { ...process.env, SWARM_HOME: home, HOME: home, USERPROFILE: home };
  const registry = fixtureRegistry({ model: "claude-haiku-4-5-20251001" });
  const cfg = config(root);
  try {
    const lines = [];
    await cmdModels([], { cfg, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => lines.push(line) });
    ok(lines.some((line) => line.includes("claude-haiku-4-5-20251001")), lines.join("\n"));
    ok(!lines.some((line) => line.startsWith("claude/")), lines.join("\n"));

    const denylisted = [];
    await cmdModels([], { cfg: { ...cfg, modelDenylist: [FIXTURE_MODEL] }, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => denylisted.push(line) });
    ok(!denylisted.some((line) => line.includes(FIXTURE_MODEL)), denylisted.join("\n"));

    writeRosterEntry("fixture", { hydratedAt: Date.now(), source: null, models: [{ provider: "fixture", model: FIXTURE_MODEL }] }, env);
    const disabledCfg = { ...cfg, providers: { ...cfg.providers, fixture: { ...cfg.providers.fixture, enabled: false } } };
    const disabled = [];
    await cmdModels([], { cfg: disabledCfg, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => disabled.push(line) });
    ok(!disabled.some((line) => line.includes(FIXTURE_MODEL)), disabled.join("\n"));
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// scripts/swarm.mjs's walk skipped `claude` by id — Claude was read outside
// the registry, and the walk could never carry its reading. A distinctive
// window from a claude adapter is the marker: the skip dropped the adapter and
// no such row could exist.
test("readProviderUsage walks a claude adapter's reading like any provider's", async () => {
  const claude = {
    id: "claude",
    runnerId: "claude",
    enabled: () => true,
    validateTask: () => [],
    capabilities: {
      readUsage: async () => providerUsageSnapshot({
        provider: "claude",
        buckets: [{ kind: "probe-marker", percent: 13, resetsAt: "2026-09-20T16:00:00Z", scope: null }],
        source: "probe",
        provenance: "live",
        exhausted: false,
        asOf: "2026-09-20T12:00:00Z",
      }),
    },
  };
  const home = mkdtempSync(join(tmpdir(), "swarm-claude-walk-"));
  try {
    const { usages } = await readProviderUsage({ providers: { claude: { enabled: true } } }, {
      registry: createProviderRegistry([claude]),
      env: { SWARM_HOME: home },
    });
    ok(usages.some((r) => r.provider === "claude" && r.limits.some((l) => l.kind === "probe-marker")), JSON.stringify(usages));
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// Cursor is the real provider, not a fixture: each surface reads its registration
// with no cursor branch in the consumer. Usage is plan c), so it is not pinned here.
test("cursor crosses registry, roster, manifest, runner and parser surfaces", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-cursor-surfaces-"));
  const root = join(home, "repo");
  mkdirSync(root, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true }); // a Cursor leaf always needs a repo to cut its tree from
  const manifest = join(root, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ resultsDir: join(home, "run"), tasks: [{ id: "write", provider: "cursor", model: "grok-4.7-low", prompt: "write" }] }));
  // Roster is read from cache; no live `agent models` spawn in this test.
  const env = { ...process.env, SWARM_HOME: home, HOME: home, USERPROFILE: home };
  const registry = defaultProviderRegistry();
  const cfg = { providers: { cursor: { enabled: true, allowedRoots: [root] } }, concurrency: 1 };
  try {
    // Opt-in: no config entry leaves cursor disabled.
    equal(registry.get("cursor").enabled({}), false);
    equal(registry.get("cursor").enabled(cfg), true);

    writeRosterEntry("cursor", { hydratedAt: Date.now(), source: null, models: [
      { provider: "cursor", model: "grok-4.7-low" },
      { provider: "cursor", model: "composer-2.5" },
    ] }, env);
    const lines = [];
    await cmdModels([], { cfg, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => lines.push(line) });
    ok(lines.some((line) => line.includes("grok-4.7-low")), lines.join("\n"));

    const hidden = [];
    await cmdModels([], { cfg: { ...cfg, providers: {} }, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => hidden.push(line) });
    ok(!hidden.some((line) => line.includes("grok-4.7-low")), hidden.join("\n"));

    const cached = rosterModels(readRosterEnvelope(env).providers);
    const plan = loadManifest(manifest, cfg, root, { providerRegistry: registry, cache: cached });
    equal(plan.tasks[0].provider, "cursor");

    const dispatch = createDispatchRegistry({ providerRegistry: registry });
    const runner = dispatch.runnerRegistry.get("cursor");
    ok(runner, "the cursor runner is registered from its provider");
    // Every cursor leaf is a writer, so the scheduler gives it a tree even with no write tools named.
    equal(runner.canEditFiles({ allowedTools: [] }), true);

    // Pure argv helper: buildDispatch would resolve the installed binary, which CI lacks.
    const task = { provider: "cursor", model: "grok-4.7-low", prompt: "hi" };
    const argv = buildCursorArgs(task, { tree: root, sessionId: null });
    equal(argv[argv.indexOf("--model") + 1], "grok-4.7-low");
    equal(argv[argv.indexOf("--workspace") + 1], root);
    ok(argv.includes("-p") && argv.includes("--trust"), argv.join(" "));
    // Ask mode is not a write boundary; the others are the edit-without-prompt flags.
    for (const flag of ["--mode", "--force", "--yolo", "-f", "-w", "--stream-partial-output"]) ok(!argv.includes(flag), flag);
    const resumed = buildCursorArgs(task, { tree: root, sessionId: "s-1" });
    equal(resumed[resumed.indexOf("--resume") + 1], "s-1");

    // The answer is the last assistant message, not the concatenated segments.
    const print = readFileSync(new URL("./fixtures/cursor/print.stdout", import.meta.url), "utf8");
    const parsed = parseCursorStream(print);
    equal(parsed.answer.trim(), "APPLE");
    ok(parsed.sessionId, "the parser carries the session id for a re-ask");
    ok(createRunnerParser("cursor"), "the cursor parser is registered by its module");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// Antigravity is a real opt-in provider: crosses registry, roster, manifest, runner, and parser.
test("antigravity crosses registry, roster, manifest, runner and parser surfaces", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-antigravity-surfaces-"));
  const root = join(home, "repo");
  mkdirSync(root, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: root, windowsHide: true });
  const manifest = join(root, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ resultsDir: join(home, "run"), tasks: [{ id: "write", provider: "antigravity", model: "gemini-4-hydrogen-low", prompt: "write" }] }));
  const env = { ...process.env, SWARM_HOME: home, HOME: home, USERPROFILE: home };
  const registry = defaultProviderRegistry();
  const cfg = { providers: { antigravity: { enabled: true, allowedRoots: [root] } }, concurrency: 1 };
  try {
    equal(registry.get("antigravity").enabled({}), false);
    equal(registry.get("antigravity").enabled(cfg), true);

    writeRosterEntry("antigravity", { hydratedAt: Date.now(), source: null, models: [
      { provider: "antigravity", model: "gemini-4-hydrogen-low" },
      { provider: "antigravity", model: "gemini-4-neon-high" },
    ] }, env);
    const lines = [];
    await cmdModels([], { cfg, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => lines.push(line) });
    ok(lines.some((line) => line.includes("gemini-4-hydrogen-low")), lines.join("\n"));

    const hidden = [];
    await cmdModels([], { cfg: { ...cfg, providers: {} }, env, registry, fetchImpl: async () => ({ ok: true }), write: (line) => hidden.push(line) });
    ok(!hidden.some((line) => line.includes("gemini-4-hydrogen-low")), hidden.join("\n"));

    const cached = rosterModels(readRosterEnvelope(env).providers);
    const plan = loadManifest(manifest, cfg, root, { providerRegistry: registry, cache: cached });
    equal(plan.tasks[0].provider, "antigravity");

    const dispatch = createDispatchRegistry({ providerRegistry: registry });
    const runner = dispatch.runnerRegistry.get("antigravity");
    ok(runner, "the antigravity runner is registered from its provider");
    equal(runner.canEditFiles({ allowedTools: [] }), true);

    const task = { provider: "antigravity", model: "gemini-4-hydrogen-low", prompt: "hi" };
    const argv = buildAntigravityArgs(task, { sessionId: null });
    equal(argv[argv.indexOf("--model") + 1], "gemini-4-hydrogen-low");
    ok(argv.includes("-p") && argv.includes("--sandbox") && argv.includes("--disable-slash-commands"), argv.join(" "));
    for (const flag of ["--mode", "--dangerously-skip-permissions"]) ok(!argv.includes(flag), flag);
    const resumed = buildAntigravityArgs(task, { sessionId: "c-1" });
    equal(resumed[resumed.indexOf("--resume") + 1], "c-1");

    const print = readFileSync(new URL("./fixtures/antigravity/print.stdout", import.meta.url), "utf8");
    const parsed = parseAntigravityStream(print);
    equal(parsed.answer.trim(), "PONG");
    ok(parsed.sessionId, "the parser carries the conversation id for a re-ask");
    ok(createRunnerParser("antigravity"), "the antigravity parser is registered by its module");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// A forced roster refresh must not run the operator's real vendor CLIs: `agy models` writes
// a sqlite WAL, an updater lock and crash logs under the HOME it is given, and those handles
// outlast the test (EPERM on Windows when the home is removed). isolate-home stubs them out.
test("a forced roster refresh runs no real vendor CLI under the test home", async () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-no-vendor-cli-"));
  const env = { ...process.env, SWARM_HOME: home, HOME: home, USERPROFILE: home };
  const cfg = { providers: { antigravity: { enabled: true, allowedRoots: [home] }, cursor: { enabled: true, allowedRoots: [home] } }, concurrency: 1 };
  try {
    await cmdModels([], { cfg, env, registry: defaultProviderRegistry(), fetchImpl: async () => ({ ok: true }), write: () => {} });
    deepEqual(readdirSync(home).filter((name) => name.startsWith(".")), [], "a vendor CLI left its dot-directory under the home");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
