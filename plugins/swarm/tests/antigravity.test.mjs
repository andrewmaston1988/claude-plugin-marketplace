import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok, rejects, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  antigravityPreflight,
  buildAntigravityArgs,
  classifyAntigravityExit,
  createAntigravityProviderAdapter,
  discoverAntigravityModels,
  parseModels,
  resolveAntigravityExecutable,
  validateAntigravityTask,
} from "../src/antigravity.mjs";
import { DEFAULT_TOOLS, defaultToolsFor } from "../src/manifest-task-policy.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/antigravity/${name}`, import.meta.url), "utf8");

test("parseModels extracts the 11 Gemini 4 ids and drops header, orchestrators, and 3P Claude rows", () => {
  const models = parseModels(fixture("models.stdout"));
  deepEqual(models, [
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-high",
    "gemini-4-carbon-low",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-low",
  ]);
  // Deduplicates repeated rows in catalog order.
  deepEqual(parseModels("gemini-4-neon-low\tNeon\ngemini-4-neon-low\tNeon\n"), ["gemini-4-neon-low"]);
});

test("buildAntigravityArgs emits print/sandbox flags, optional resume/schema/add-dir, and forbids --mode / --dangerously-skip-permissions", () => {
  const prompt = 'Check "quotes" & pipes | $HOME %LOCALAPPDATA% `cmd`';
  const task = {
    model: "gemini-4-hydrogen-low",
    prompt,
    cwd: "/repo/wt",
    outputDir: "/repo/out",
    additionalDirs: ["/repo/wt", "/repo/extra", "/repo/extra"],
    returns: { type: "object" },
  };
  const argv = buildAntigravityArgs(task, {
    sessionId: "conv-42",
    schemaPath: "/tmp/schema.json",
    additionalDirs: ["/repo/out", "/repo/shared"],
  });
  deepEqual(argv, [
    "-p", prompt,
    "--output-format", "stream-json",
    "--model", "gemini-4-hydrogen-low",
    "--sandbox",
    "--disable-slash-commands",
    "--resume", "conv-42",
    "--json-schema", "/tmp/schema.json",
    "--add-dir", "/repo/extra",
    "--add-dir", "/repo/out",
    "--add-dir", "/repo/shared",
  ]);
  for (const forbidden of ["--mode", "--dangerously-skip-permissions", "--force", "--yolo"]) {
    ok(!argv.includes(forbidden), `unexpected flag ${forbidden}`);
  }
  // Without task.returns, schemaPath is not passed.
  const noReturns = buildAntigravityArgs({ model: "gemini-4-neon-low", prompt: "hi" }, { schemaPath: "/tmp/s.json" });
  ok(!noReturns.includes("--json-schema"));
});

test("buildAntigravityArgs grants a write-capable leaf command(*) through --settings", () => {
  const argv = buildAntigravityArgs({ model: "gemini-4-hydrogen-low", prompt: "go", allowedTools: "Read,Grep,Glob,Bash" }, {});
  const at = argv.indexOf("--settings");
  ok(at >= 0, "a writer carries --settings");
  deepEqual(JSON.parse(argv[at + 1]), { permissions: { allow: ["command(*)"] } });
  // Edit counts as write capability the same way Bash does.
  ok(buildAntigravityArgs({ model: "gemini-4-hydrogen-low", prompt: "go", allowedTools: "Read,Edit" }, {}).includes("--settings"));
  ok(!argv.includes("--dangerously-skip-permissions"));
});

test("buildAntigravityArgs leaves a read-only leaf without --settings", () => {
  const base = { model: "gemini-4-hydrogen-low", prompt: "go", allowedTools: "Read,Grep,Glob" };
  const reader = buildAntigravityArgs(base, {});
  const writer = buildAntigravityArgs({ ...base, allowedTools: "Read,Grep,Glob,Bash" }, {});
  equal(reader.includes("--settings"), false, "a reader gets no grant");
  equal(writer.length, reader.length + 2, "only the writer's argv grows by the --settings pair");
  deepEqual(reader, buildAntigravityArgs({ ...base, allowedTools: undefined }, {}), "the reader's argv is unchanged");
});

test("config.default.json omits providers.antigravity.path and Windows resolution falls back to %LOCALAPPDATA%\\agy\\bin\\agy.exe", () => {
  const shipped = JSON.parse(readFileSync(new URL("../config.default.json", import.meta.url), "utf8"));
  equal(shipped.providers.antigravity.enabled, false);
  equal(Object.hasOwn(shipped.providers.antigravity, "path"), false);

  const localAppData = "C:\\Users\\Test\\AppData\\Local";
  const expectedFallback = join(localAppData, "agy", "bin", "agy.exe");
  const missWhere = () => ({ status: 1, stdout: "", stderr: "" });
  const fakeFs = { existsSync: (p) => p === expectedFallback };
  equal(
    resolveAntigravityExecutable({ localAppData, platform: "win32", fs: fakeFs, _spawnSync: missWhere }),
    expectedFallback,
  );

  // PATH hit wins over fallback.
  const pathExe = "C:\\Program Files\\agy\\agy.exe";
  const hitWhere = () => ({ status: 0, stdout: `${pathExe}\r\n`, stderr: "" });
  equal(
    resolveAntigravityExecutable({ localAppData, platform: "win32", fs: { existsSync: (p) => p === pathExe }, _spawnSync: hitWhere }),
    pathExe,
  );

  // Explicit override returns verbatim.
  equal(resolveAntigravityExecutable({ path: "/custom/agy", platform: "win32" }), "/custom/agy");

  // Missing everywhere throws with actionable fix.
  throws(
    () => resolveAntigravityExecutable({ localAppData, platform: "win32", fs: { existsSync: () => false }, _spawnSync: missWhere }),
    /agy.*LOCALAPPDATA|install the Antigravity CLI/i,
  );
});

test("discoverAntigravityModels parses catalog and fails with actionable fix on missing binary or auth error", async () => {
  const models = await discoverAntigravityModels(
    { providers: { antigravity: { enabled: true, path: "/bin/agy" } } },
    { run: async () => ({ code: 0, stdout: fixture("models.stdout"), stderr: "" }) },
  );
  equal(models.length, 11);
  deepEqual(models[0], { provider: "antigravity", model: "gemini-4-neon-high", runner: "antigravity" });

  await rejects(
    () => discoverAntigravityModels(
      { providers: { antigravity: { enabled: true } } },
      { platform: "win32", localAppData: "", fs: { existsSync: () => false }, _spawnSync: () => ({ status: 1, stdout: "" }) },
    ),
    /install the Antigravity CLI/i,
  );

  await rejects(
    () => discoverAntigravityModels(
      { providers: { antigravity: { enabled: true, path: "/bin/agy" } } },
      { run: async () => ({ code: 1, stdout: "", stderr: "Authentication required" }) },
    ),
    /run `agy` to authenticate/i,
  );

  await rejects(
    () => discoverAntigravityModels(
      { providers: { antigravity: { enabled: true, path: "/bin/agy" } } },
      { run: async () => ({ code: 0, stdout: "Fetching available models...\nclaude-opus-5-5-low\tClaude\n", stderr: "" }) },
    ),
    /no Gemini 4 ids/i,
  );
});

test("validateAntigravityTask refuses unsupported contracts and forwards settings.env", () => {
  const base = { model: "gemini-4-neon-low", cwd: "/trees/leaf", originalCwd: "/repo", worktreeName: "leaf" };
  const enoent = () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); };
  equal(validateAntigravityTask(base, { _readFileSync: enoent }), null);
  equal(validateAntigravityTask({ ...base, settings: { env: { FOO: "bar" } } }, { _readFileSync: enoent }), null);

  match(validateAntigravityTask({ ...base, contextWindow: "1m" }), /contextWindow/);
  match(validateAntigravityTask({ ...base, effort: "high" }), /effort/);
  match(validateAntigravityTask({ ...base, settings: { model: "x" } }), /settings\.env/);
  match(validateAntigravityTask({ ...base, settings: "bad" }), /JSON object/);
  match(validateAntigravityTask({ ...base, settings: { env: "bad" } }), /settings\.env must be a JSON object/);
  match(validateAntigravityTask({ ...base, writeRoots: [{ kind: "directory", path: "/other" }] }), /writeRoots/);
  match(validateAntigravityTask({ model: "gemini-4-neon-low", cwd: "/repo", originalCwd: "/repo" }), /live checkout/);

  // settings.env merges over cfg.env in buildInvocation.
  const adapter = createAntigravityProviderAdapter({ executable: "/bin/agy", _readFileSync: enoent });
  const inv = adapter.runner.buildInvocation(
    { ...base, prompt: "hi", settings: { env: { A: "task", B: "2" } } },
    "hi",
    { config: { providers: { antigravity: { enabled: true, env: { A: "cfg", C: "3" } } } } },
  );
  equal(inv.argv[0], "/bin/agy");
  deepEqual(inv.env, { A: "task", B: "2", C: "3" });
});

test("validateAntigravityTask checks mcp.off against user and workspace mcp_config.json", () => {
  const home = "/fake/home";
  const repo = "/fake/repo";
  const userCfg = join(home, ".gemini", "config", "mcp_config.json");
  const repoCfg = join(repo, ".agents", "mcp_config.json");
  const reader = (files) => (p) => {
    if (Object.hasOwn(files, p)) return files[p];
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  const task = { model: "gemini-4-neon-low", cwd: "/trees/leaf", originalCwd: repo, checkoutToplevel: repo, worktreeName: "leaf", mcpOff: ["blender"] };

  // Non-overlapping passes.
  equal(validateAntigravityTask(task, { _home: home, _readFileSync: reader({ [userCfg]: JSON.stringify({ mcpServers: { scout: {} } }) }) }), null);
  // User overlap fails.
  match(validateAntigravityTask(task, { _home: home, _readFileSync: reader({ [userCfg]: JSON.stringify({ mcpServers: { blender: {} } }) }) }), /blender/);
  // Repo overlap fails.
  match(validateAntigravityTask(task, { _home: home, _readFileSync: reader({ [repoCfg]: JSON.stringify({ mcpServers: { blender: {} } }) }) }), /blender/);
  // An empty file is a migration artefact, not a config: there are no servers to switch off.
  equal(validateAntigravityTask(task, { _home: home, _readFileSync: reader({ [userCfg]: "" }) }), null);
  equal(validateAntigravityTask(task, { _home: home, _readFileSync: reader({ [repoCfg]: " \n\t" }) }), null);
  // Malformed non-empty JSON still fails closed.
  match(validateAntigravityTask(task, { _home: home, _readFileSync: reader({ [repoCfg]: "{" }) }), /Cannot read Antigravity MCP config/);
});

test("classifyAntigravityExit classifies unknown-model, login, runner error, and clean exit", () => {
  equal(classifyAntigravityExit({ code: 0, stderr: "" }), null);
  const badModel = classifyAntigravityExit({
    code: 1,
    stderr: 'error: invalid model selection (--model "bogus"): unknown\nAvailable models:\n  Gemini 4 Neon (High)',
  });
  equal(badModel.kind, "unknown-model");
  ok(!badModel.message.includes("Available models"), badModel.message);

  equal(classifyAntigravityExit({ code: 1, stderr: "Not authenticated" }).kind, "login");
  equal(classifyAntigravityExit({ code: 2, stderr: "boom\ndetail" }).kind, "runner");
  match(classifyAntigravityExit({ code: 2, stderr: "boom\ndetail" }).message, /code 2: boom/);
});

test("defaultToolsFor returns DEFAULT_TOOLS for antigravity", () => {
  equal(defaultToolsFor("antigravity", ["mcp__scout"]), DEFAULT_TOOLS);
});

test("antigravityPreflight blocks live/cached exhaustion and exempts stale, reset, fallbackModel, and quotaPreflight:false", async () => {
  const NOW = Date.parse("2026-12-04T04:00:00Z");
  const exhausted = (provenance, resetsAt = "2026-12-04T08:00:00Z") => async () => ({
    provider: "antigravity",
    provenance,
    exhausted: true,
    buckets: [{ id: "gemini-5h", kind: "session", percent: 100, remainingFraction: 0, resetsAt, scope: "gemini" }],
  });
  const tasks = [{ id: "leaf-1", provider: "antigravity", model: "gemini-4-hydrogen-low" }];

  // Live and fresh cached exhaustion both block tasks without fallbackModel.
  for (const prov of ["live", "cached"]) {
    const res = await antigravityPreflight(exhausted(prov), { tasks, now: NOW });
    equal(res.ok, false, prov);
    match(res.error, /leaf-1/);
  }
  // Fallback-defended task dispatches even when exhausted.
  equal((await antigravityPreflight(exhausted("live"), { tasks: [{ ...tasks[0], fallbackModel: "claude-sonnet-5" }], now: NOW })).ok, true);
  // quotaPreflight: false skips preflight entirely.
  equal((await antigravityPreflight(exhausted("live"), { config: { quotaPreflight: false }, tasks, now: NOW })).ok, true);
  // Already-reset window dispatches.
  equal((await antigravityPreflight(exhausted("live", "2026-12-04T03:00:00Z"), { tasks, now: NOW })).ok, true);
  // Stale exhaustion warns and dispatches anyway.
  const warnings = [];
  const staleRes = await antigravityPreflight(exhausted("stale"), { tasks, now: NOW, io: { stdout: (m) => warnings.push(m) } });
  equal(staleRes.ok, true);
  ok(warnings.some((w) => /stale/i.test(w)));
});
