import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, notEqual, ok, throws } from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCursorArgs,
  classifyCursorExit,
  createCursorProviderAdapter,
  cursorShellAllowLine,
  installCursorTreeConfig,
  parseModels,
  resolveCursorExecutable,
  validateCursorTask,
} from "../src/cursor.mjs";
import { classifyFailure } from "../src/scheduler/run-task.mjs";

// Captures from the Cursor CLI.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "cursor");
const read = (name, ext) => readFileSync(join(FIXTURES, `${name}.${ext}`), "utf8");

// The twelve ids the catalog decision keeps: composer, the 4.5 and 4.6 Grok line, 4.7.
const INCLUDED = [
  "composer-2.5",
  "cursor-grok-4.5-high", "cursor-grok-4.5-low", "cursor-grok-4.5-medium",
  "cursor-grok-4.6-high", "cursor-grok-4.6-low", "cursor-grok-4.6-medium", "cursor-grok-4.6-xhigh",
  "grok-4.7-high", "grok-4.7-low", "grok-4.7-medium", "grok-4.7-xhigh",
];

const FLAGS_NEVER_PASSED = ["--mode", "--force", "--yolo", "-f", "-w", "--stream-partial-output"];

test("models text parses to exactly the included ids", () => {
  // Compared as a set: the catalog order is the CLI's, not the contract's.
  deepEqual([...parseModels(read("models", "stdout"))].sort(), INCLUDED);
});

test("argv is the print-mode line in the pinned order, with no forbidden flag", () => {
  const task = { model: "grok-4.7-low", prompt: "Reply with one word: OK" };
  const argv = buildCursorArgs(task, { tree: "C:/wt/leaf" });
  deepEqual(argv, [
    "-p", task.prompt, "--output-format", "stream-json",
    "--model", "grok-4.7-low", "--workspace", "C:/wt/leaf", "--trust",
  ]);
  for (const flag of FLAGS_NEVER_PASSED) ok(!argv.includes(flag), `${flag} must not be passed`);
});

test("a re-ask adds --resume <session_id> and changes nothing else", () => {
  const task = { model: "grok-4.7-low", prompt: "Reply with one word: OK" };
  const fresh = buildCursorArgs(task, { tree: "C:/wt/leaf" });
  const resumed = buildCursorArgs(task, { tree: "C:/wt/leaf", sessionId: "sid-1" });
  const at = resumed.indexOf("--resume");
  ok(at >= 0, "--resume present");
  equal(resumed[at + 1], "sid-1");
  deepEqual(resumed.filter((_, i) => i !== at && i !== at + 1), fresh);
  for (const flag of FLAGS_NEVER_PASSED) ok(!resumed.includes(flag), `${flag} must not be passed`);
});

test("a prompt with quotes and shell metacharacters reaches argv as one unchanged element", () => {
  const prompt = `say "hi" & rm -rf %PATH% | Set-Content x.txt; $env:X \`y\``;
  const argv = buildCursorArgs({ model: "grok-4.7-low", prompt }, { tree: "C:/wt/leaf" });
  equal(argv[argv.indexOf("-p") + 1], prompt);
});

test("Windows Cursor child clears Git Bash selectors and preserves leaf environment", () => {
  const parent = { SHELL: "C:/Git/usr/bin/bash.exe", MSYSTEM: "MINGW64", PATH: "git;system", HOME: "home", USERPROFILE: "profile", CURSOR_API_KEY: "token", SWARM_LEAF: "1" };
  const make = (platform) => createCursorProviderAdapter({ executable: { node: "node", script: "agent" }, platform }).runner
    .buildInvocation({ model: "grok-4.7-low", cwd: "tree" }, "write", { config: { providers: { cursor: { env: { EXTRA: "kept" } } } } });
  const windows = { ...parent, ...make("win32").env };
  equal(windows.SHELL, undefined);
  equal(windows.MSYSTEM, undefined);
  deepEqual({ ...windows, SHELL: parent.SHELL, MSYSTEM: parent.MSYSTEM }, { ...parent, EXTRA: "kept" });
  deepEqual({ ...parent, ...make("linux").env }, { ...parent, EXTRA: "kept" });
});

// A fake install: versions/<name>/{<nodeName>,index.js}. The mtime is set opposite to
// the name's date so a resolver that sorts by mtime picks the wrong directory.
function fakeInstall(versions, nodeName = "node.exe") {
  const root = mkdtempSync(join(tmpdir(), "cursor-resolve-"));
  const versionsDir = join(root, "cursor-agent", "versions");
  for (const name of Object.keys(versions)) {
    const dir = join(versionsDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, nodeName), "");
    writeFileSync(join(dir, "index.js"), "");
  }
  for (const [name, when] of Object.entries(versions)) utimesSync(join(versionsDir, name), when, when);
  return { root, versionsDir };
}

test("resolution picks the newest versions/<version> by its date and spawns its node.exe + index.js", () => {
  const { root, versionsDir } = fakeInstall({
    "2026.11.20-aaaaaaa": new Date("2026-11-29T00:00:00Z"),
    "2026.11.22-e9042b2": new Date("2026-11-01T00:00:00Z"),
  });
  try {
    const { node, script } = resolveCursorExecutable({ localAppData: root, platform: "win32", fs });
    const newest = join(versionsDir, "2026.11.22-e9042b2");
    equal(node, join(newest, "node.exe"));
    equal(script, join(newest, "index.js"));
    equal(basename(node), "node.exe");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing binary fails resolution with the install fix named", () => {
  const empty = mkdtempSync(join(tmpdir(), "cursor-empty-"));
  try {
    throws(() => resolveCursorExecutable({ localAppData: empty, platform: "win32", fs }), /install/i);
    throws(() => resolveCursorExecutable({ dataHome: empty, platform: "linux", fs }), /install/i);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("on Linux resolution reads the data home and spawns the bundled node, never node.exe", () => {
  const versions = { "2026.12.04-3564be9": new Date("2026-11-01T00:00:00Z"), "2026.11.20-aaaaaaa": new Date("2026-12-01T00:00:00Z") };
  const linux = fakeInstall(versions, "node");
  const windows = fakeInstall(versions);
  try {
    const { node, script } = resolveCursorExecutable({ dataHome: linux.root, platform: "linux", fs });
    equal(node, join(linux.versionsDir, "2026.12.04-3564be9", "node"));
    equal(script, join(linux.versionsDir, "2026.12.04-3564be9", "index.js"));
    throws(() => resolveCursorExecutable({ dataHome: windows.root, platform: "linux", fs }), /install/i);
  } finally {
    rmSync(linux.root, { recursive: true, force: true });
    rmSync(windows.root, { recursive: true, force: true });
  }
});

test("a valid task validates to null", () => {
  equal(validateCursorTask({ model: "grok-4.7-low", prompt: "x" }), null);
});

test("authored contracts the CLI cannot express fail validation, naming the reason", () => {
  const base = { model: "grok-4.7-low", prompt: "x" };
  const refused = [
    ["settings", { settings: { env: { A: "1" } } }, /settings/i],
    ["typed write root", { writeRoots: [{ kind: "file", path: "C:/x/y.txt" }] }, /write/i],
    ["effort", { effort: "high" }, /effort/i],
    ["contextWindow", { contextWindow: "1m" }, /contextWindow/],
  ];
  for (const [label, patch, pattern] of refused) {
    const problem = validateCursorTask({ ...base, ...patch });
    equal(typeof problem, "string", `${label} must fail validation`);
    match(problem, pattern, label);
  }
});

test("a successful print run classifies as no error", () => {
  equal(classifyCursorExit({ code: 0, stdout: read("print", "stdout"), stderr: "" }), null);
});

test("an unknown model is an error that does not quote the catalog as the answer", () => {
  const unknown = classifyCursorExit({
    code: 1, stdout: read("badmodel", "stdout"), stderr: read("badmodel", "stderr"),
  });
  ok(unknown, "unknown model is an error");
  ok(unknown.kind, "kind is set");
  match(unknown.message, /not-a-cursor-model/);
  ok(!unknown.message.includes("gpt-5.3-codex-low"), "catalog list is not the message");
});

test("a workspace trust refusal is a runner error distinct from an unknown model", () => {
  const unknown = classifyCursorExit({
    code: 1, stdout: read("badmodel", "stdout"), stderr: read("badmodel", "stderr"),
  });
  const trust = classifyCursorExit({ code: 1, stdout: "", stderr: read("untrusted", "stderr") });
  ok(trust, "trust refusal is an error");
  notEqual(trust.kind, unknown.kind);
  match(trust.message, /trust/i);
});

test("exit 1 with no terminal result is a runner error", () => {
  ok(classifyCursorExit({ code: 1, stdout: "", stderr: "" }));
});

test("cli-config.json EPERM rename race classifies as transient-startup", () => {
  const err = "Error: EPERM: operation not permitted, rename 'C:\\Users\\Andrew\\.cursor\\cli-config.json.43640.uuid.tmp' -> 'C:\\Users\\Andrew\\.cursor\\cli-config.json'";
  const res = classifyCursorExit({ code: 1, stdout: "", stderr: err });
  equal(res.kind, "transient-startup");
  match(res.message, /EPERM/);
});

test("a Cursor usage limit classifies as quota, a rate limit as rate-limited", () => {
  for (const stderr of ["ConnectError: [resource_exhausted] PRO_USER_USAGE_LIMIT", "FREE_USER_USAGE_LIMIT", "You have hit your usage limit"]) {
    equal(classifyCursorExit({ code: 1, stdout: "", stderr })?.kind, "quota", stderr);
  }
  for (const stderr of ["FREE_USER_RATE_LIMIT_EXCEEDED", "ConnectError: [resource_exhausted] try later"]) {
    equal(classifyCursorExit({ code: 1, stdout: "", stderr })?.kind, "rate-limited", stderr);
  }
  // A clean exit is never re-read for limit wording, even if the answer mentions one.
  equal(classifyCursorExit({ code: 0, stdout: read("print", "stdout"), stderr: "usage limit" }), null);
});

test("a missing login fails with the login fix named", () => {
  const problem = classifyCursorExit({ code: 1, stdout: "", stderr: "Authentication required" });
  ok(problem, "missing login is an error");
  match(problem.message, /login/i);
});

// The pool reading the preflight sees: a 100% pool, at the given provenance, counting its calls.
function poolReader(percentUsed, provenance) {
  const reader = async () => {
    reader.calls += 1;
    return { pool: { percentUsed, resetAt: "2026-12-05T00:00:00.000Z", provenance }, tokensByModel: {}, nonSeatable: [] };
  };
  reader.calls = 0;
  return reader;
}
const LEAF = [{ id: "leaf-a", model: "grok-4.7-low" }];

test("a LIVE 100% pool blocks Cursor dispatch at preflight, naming the undefended leaf", async () => {
  const readUsage = poolReader(100, "live");
  const { preflight } = createCursorProviderAdapter({ readUsage }).capabilities;
  const result = await preflight({ tasks: LEAF });
  equal(readUsage.calls, 1, "the preflight reads the pool once");
  equal(result.ok, false);
  match(result.error, /exhausted/);
  match(result.error, /leaf-a/);
});

test("a CACHED 100% pool does not block Cursor dispatch", async () => {
  const readUsage = poolReader(100, "cached");
  const result = await createCursorProviderAdapter({ readUsage }).capabilities.preflight({ tasks: LEAF });
  equal(readUsage.calls, 1);
  equal(result.ok, true);
});

test("a STALE 100% pool warns and still dispatches", async () => {
  const lines = [];
  const readUsage = poolReader(100, "stale");
  const result = await createCursorProviderAdapter({ readUsage })
    .capabilities.preflight({ tasks: LEAF, io: { stdout: (line) => lines.push(line) } });
  equal(result.ok, true);
  equal(lines.length, 1);
  match(lines[0], /stale reading/);
  match(lines[0], /dispatching anyway/);
});

test("a live pool under 100% does not block Cursor dispatch", async () => {
  const result = await createCursorProviderAdapter({ readUsage: poolReader(99.9, "live") })
    .capabilities.preflight({ tasks: LEAF });
  equal(result.ok, true);
});

test("an unreadable pool (unknown, no percent) does not block Cursor dispatch", async () => {
  const result = await createCursorProviderAdapter({ readUsage: poolReader(null, "unknown") })
    .capabilities.preflight({ tasks: LEAF });
  equal(result.ok, true);
});

test("a live 100% pool still dispatches tasks that carry a fallbackModel", async () => {
  const fallback = [{ id: "leaf-b", model: "grok-4.7-low", fallbackModel: "claude-sonnet-5-5" }];
  const result = await createCursorProviderAdapter({ readUsage: poolReader(100, "live") })
    .capabilities.preflight({ tasks: fallback });
  equal(result.ok, true);
});

test("with no reader wired, preflight dispatches and reads nothing", async () => {
  const result = await createCursorProviderAdapter({}).capabilities.preflight({ tasks: LEAF });
  equal(result.ok, true);
});

const REFUSED = [{ program: "cargo", command: "cargo build" }, { program: "npm", command: "npm test" }];
const runner = () => createCursorProviderAdapter({ executable: { node: "node", script: "agent.js" } }).runner;

test("a leaf that recovers from a shell refusal and delivers a final answer succeeds", () => {
  const result = runner().classifyExit({ code: 0 }, { output: "the leaf's answer", shellRefused: REFUSED },
    { model: "composer-2.5" }, { stdout: read("refused", "stdout"), stderr: "" });
  equal(result.error, undefined, "recovered leaf must not be retroactively failed");
  equal(result.output, "the leaf's answer");
  equal(result.terminal, true);
});

test("a shell refusal with no final answer fails as shell-refused and names each program and deny rules", () => {
  const { error, terminal } = runner().classifyExit({ code: 0 }, { output: "", shellRefused: REFUSED },
    { model: "composer-2.5" }, { stdout: read("refused", "stdout") });
  equal(error.code, "shell-refused");
  equal(terminal, false);
  match(error.message, /refused shell programs that never ran: cargo, npm/);
  match(error.message, /check the effective Cursor deny rules for these commands/);
  match(error.message, /refused: "cargo build"/);
});

test("the shell-refused message uses the singular when one program was refused", () => {
  const { error } = runner().classifyExit({ code: 0 }, { output: "", shellRefused: [{ program: "cargo", command: "cargo build" }] },
    { model: "composer-2.5" }, { stdout: read("refused", "stdout") });
  match(error.message, /deny rules for this command\b/);
});

test("the refused example command is truncated to 120 characters", () => {
  const long = "cargo build " + "x".repeat(300);
  const { error } = runner().classifyExit({ code: 0 }, { output: "", shellRefused: [{ program: "cargo", command: long }] },
    { model: "composer-2.5" }, { stdout: read("refused", "stdout") });
  equal(/refused: "([^"]*)"/.exec(error.message)[1].length, 120);
});

test("a real runner failure wins over a shell refusal", () => {
  const result = runner().classifyExit({ code: 1 }, { output: "x", shellRefused: REFUSED },
    { model: "composer-2.5" }, { stdout: "", stderr: "You have hit your usage limit" });
  equal(result.error.code, "quota", "quota keeps its own code so fallbackModel still applies");
});

test("cursorShellAllowLine lists the Shell(…) entries from permissions.allow", () => {
  const home = mkdtempSync(join(tmpdir(), "cursor-allow-"));
  try {
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "cli-config.json"), JSON.stringify({ permissions: { allow: ["Read(**)", "Shell(git)", "Shell(cargo)"] } }));
    const line = cursorShellAllowLine({ home });
    match(line, /allows Shell\(git\), Shell\(cargo\)/);
    ok(!line.includes("Read("), "only Shell(…) entries are shown");
    match(line, /swarm grants Shell\(\*\) to each leaf in its tree's \.cursor\/cli\.json/);
    match(line, /~\/\.cursor\/cli-config\.json deny list/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("cursorShellAllowLine says swarm grants Shell(*) when the file is missing, broken or has no Shell entry", () => {
  const home = mkdtempSync(join(tmpdir(), "cursor-allow-"));
  const file = join(home, ".cursor", "cli-config.json");
  const refusal = /no Shell\(…\) allow.*swarm grants Shell\(\*\) to each leaf.*the global deny list still applies/;
  try {
    match(cursorShellAllowLine({ home }), refusal, "missing file");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(file, "{");
    match(cursorShellAllowLine({ home }), refusal, "broken JSON");
    writeFileSync(file, JSON.stringify({ permissions: { allow: ["Read(**)"] } }));
    match(cursorShellAllowLine({ home }), refusal, "no Shell entries");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("classifyFailure: a Cursor leaf's usage limit is quota, resource_exhausted is rate-limited", () => {
  equal(classifyFailure({ output: "PRO_USER_USAGE_LIMIT", provider: "cursor" }), "quota");
  equal(classifyFailure({ output: "[resource_exhausted]", provider: "cursor" }), "rate-limited");
  equal(classifyFailure({ output: "[resource_exhausted]", provider: "claude" }), "failed");
});

test("installCursorTreeConfig cleans up leftover swarm files from a prior crashed run without duplicating hooks", () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-crash-resume-"));
  try {
    // First run crashes before restore() runs.
    installCursorTreeConfig(tree, { wrapper: "/opt/swarm/bin/swarm-hook.sh", platform: "linux" });
    ok(fs.existsSync(join(tree, ".cursor", "hooks.json")));
    ok(fs.existsSync(join(tree, ".cursor", "cli.json")));

    // Second (resumed) run must deduplicate hooks and remove both leftover files on restore.
    const restore = installCursorTreeConfig(tree, { wrapper: "/opt/swarm/bin/swarm-hook.sh", platform: "linux" });
    const hooks = JSON.parse(readFileSync(join(tree, ".cursor", "hooks.json"), "utf8"));
    equal(hooks.hooks.beforeShellExecution.length, 1, "stale swarm hook entry is not duplicated");
    restore();
    ok(!fs.existsSync(join(tree, ".cursor", "hooks.json")), "leftover hooks.json removed");
    ok(!fs.existsSync(join(tree, ".cursor", "cli.json")), "leftover cli.json removed");
    ok(!fs.existsSync(join(tree, ".cursor")), "empty .cursor dir removed");
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});

test("installCursorTreeConfig preserves user hooks while stripping stale swarm entries on restore", () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-user-hooks-"));
  try {
    mkdirSync(join(tree, ".cursor"), { recursive: true });
    writeFileSync(join(tree, ".cursor", "hooks.json"), JSON.stringify({
      version: 1,
      hooks: {
        beforeShellExecution: [
          { command: "my-custom-hook" },
          { command: "\"/old/swarm-hook.sh\" PreToolUse deny cursor hooks/leaf-guard.mjs" },
        ],
      },
    }, null, 2));
    const restore = installCursorTreeConfig(tree, { wrapper: "/new/swarm-hook.sh", platform: "linux" });
    const during = JSON.parse(readFileSync(join(tree, ".cursor", "hooks.json"), "utf8"));
    equal(during.hooks.beforeShellExecution.length, 2, "user hook + one fresh swarm hook");
    restore();
    const after = JSON.parse(readFileSync(join(tree, ".cursor", "hooks.json"), "utf8"));
    deepEqual(after.hooks.beforeShellExecution, [{ command: "my-custom-hook" }], "user hook kept, stale swarm hook stripped");
  } finally {
    rmSync(tree, { recursive: true, force: true });
  }
});
