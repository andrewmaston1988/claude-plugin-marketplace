// Stage 0 CLI route — the installed `swarm` chain asserted process by process.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCliInProcess } from "./helpers/cli.mjs";

const RESOLVER_SRC = fileURLToPath(new URL("../statusline/resolver.mjs", import.meta.url));
const BIN_SRC = fileURLToPath(new URL("../bin/swarm.mjs", import.meta.url));
const KEY = "swarm@andrewmaston1988-claude-plugins";
const PORTED = "version";
const UNPORTED = ["status", "run-does-not-exist"];
const POSIX_ONLY = process.platform === "win32" && "fake launcher scripts are executable on POSIX only";

const tmp = () => mkdtempSync(join(tmpdir(), "swarm-cli-launcher-"));

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

function registry(dir, installPath) {
  const path = join(dir, "installed_plugins.json");
  writeJson(path, { plugins: { [KEY]: [{ scope: "user", installPath, lastUpdated: "2026-09-09T00:00:00Z" }] } });
  return path;
}

function processLog(dir) {
  const path = join(dir, "processes.jsonl");
  writeFileSync(path, "");
  return path;
}

function readLog(path) {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

const LAUNCHER_BODY = `import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, isAbsolute, resolve } from "node:path";
const argv = process.argv.slice(2);
appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({
  role: "launcher", exe: process.env.SWARM_FAKE_LAUNCHER, argv, cwd: process.cwd(), swm: process.env.SWARM_HOME,
}) + "\\n");
let root = null;
const rest = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--plugin-root") root = argv[++i];
  else if (argv[i] === "--state-dir") i++;
  else rest.push(argv[i]);
}
if (!root) { process.stderr.write("fake launcher: no --plugin-root\\n"); process.exit(2); }
const raw = process.env.SWARM_HOME;
const home = raw ? (isAbsolute(raw) ? raw : resolve(root, raw).replaceAll("\\\\", "/")) : resolve(root, "..", ".swarm").replaceAll("\\\\", "/");
if (rest[0] === ${JSON.stringify(PORTED)}) { process.stdout.write("launcher-ported\\n"); process.exit(0); }
const r = spawnSync(process.execPath, [join(root, "scripts", "swarm.mjs"), ...rest], {
  stdio: "inherit", windowsHide: true, env: { ...process.env, SWARM_HOME: home },
});
process.exit(r.status ?? 1);
`;

// A fake launcher executable injected at call time: a POSIX shell shim that runs a
// Node script, so both the launcher path and its argv are observable without a binary.
function writeLauncher(launcherPath) {
  mkdirSync(dirname(launcherPath), { recursive: true });
  const body = join(`${launcherPath}.fake.mjs`);
  writeFileSync(body, LAUNCHER_BODY);
  writeFileSync(launcherPath, `#!/bin/sh\nexport SWARM_FAKE_LAUNCHER="${launcherPath}"\nexec "${process.execPath}" "${body}" "$@"\n`);
  chmodSync(launcherPath, 0o755);
}

const ENGINE_FIXTURE = `import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
export async function main() {
  appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({
    role: "engine", exe: process.argv[1], file: import.meta.url, argv: process.argv.slice(2), cwd: process.cwd(), swm: process.env.SWARM_HOME,
  }) + "\\n");
  process.stdout.write("engine-ran\\n");
  return 0;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const code = await main();
  setTimeout(() => process.exit(code), 150);
}
`;

const BIN_STUB = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({
  role: "bin-swarm", exe: process.argv[1], argv: process.argv.slice(2), cwd: process.cwd(), swm: process.env.SWARM_HOME,
}) + "\\n");
process.stdout.write("bin-swarm-ran\\n");
`;

const binWrapper = (installRoot) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import * as real from "./swarm-real.mjs";
appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({
  role: "bin-swarm", exe: process.argv[1], argv: process.argv.slice(2), cwd: process.cwd(), swm: process.env.SWARM_HOME,
}) + "\\n");
if (typeof real.runCli !== "function") { process.stderr.write("bin/swarm.mjs exposes no runCli\\n"); process.exit(2); }
const code = await real.runCli({ pluginRoot: ${JSON.stringify(installRoot)}, argv: process.argv.slice(2), env: process.env });
setTimeout(() => process.exit(code), 150);
`;

const CONFIG_FIXTURE = (stateRoot, key) => `import { appendFileSync } from "node:fs";
export function swarmHome(env = process.env) { return env.SWARM_HOME || ${JSON.stringify(stateRoot)}; }
export function fetchStateDir(pluginRoot, env = process.env) {
  appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({ role: "fetchStateDir", pluginRoot, swm: env.SWARM_HOME }) + "\\n");
  return { stateRoot: ${JSON.stringify(stateRoot)}, key: ${JSON.stringify(key)}, fetchDir: ${JSON.stringify(join(stateRoot, "fetch", key))} };
}
`;

const STALE_RESOLVER = `#!/usr/bin/env node
import { readFileSync, appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({ role: "stale-resolver", argv: process.argv.slice(2) }) + "\\n");
const reg = JSON.parse(readFileSync(process.env.SWARM_PLUGIN_REGISTRY, "utf8"));
const install = reg.plugins[${JSON.stringify(KEY)}][0].installPath;
const rest = process.argv.slice(2).slice(1);
const r = spawnSync(process.execPath, [join(install, "bin", "swarm.mjs"), ...rest], { stdio: "inherit", windowsHide: true });
process.exit(r.status ?? 1);
`;

function resolverCopy(dir) {
  const path = join(dir, "userbin", "swarm-resolver.mjs");
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(RESOLVER_SRC, path);
  return path;
}

const CONFIG_SOURCES = ["config.mjs", "config-leaf-checks.mjs", "leaf-plugins.mjs", "leaf-mcp.mjs"];
function copyProductionConfig(install) {
  mkdirSync(join(install, "src"), { recursive: true });
  for (const name of CONFIG_SOURCES) {
    copyFileSync(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), join(install, "src", name));
  }
}

function symlinkOrSkip(t, target, link) {
  try {
    symlinkSync(target, link, "file");
    return true;
  } catch (e) {
    t.skip(`cannot create symlink: ${e.message}`);
    return false;
  }
}

// The real bin/swarm.mjs copied beside a logging wrapper, so a stale resolver's
// `node bin/swarm.mjs` hop is both recorded and actually exercised.
function realBinInstall(dir, name = "install") {
  const install = join(dir, name);
  mkdirSync(join(install, "bin"), { recursive: true });
  mkdirSync(join(install, "scripts"), { recursive: true });
  mkdirSync(join(install, "src"), { recursive: true });
  copyFileSync(BIN_SRC, join(install, "bin", "swarm-real.mjs"));
  writeFileSync(join(install, "bin", "swarm.mjs"), binWrapper(install));
  writeFileSync(join(install, "scripts", "swarm.mjs"), ENGINE_FIXTURE);
  writeFileSync(join(install, "src", "config.mjs"), CONFIG_FIXTURE(join(dir, "state-root"), "aaaaaaaaaaaa"));
  return install;
}

const runNode = (args, { env = {}, cwd } = {}) => spawnSync(process.execPath, args, {
  encoding: "utf8", timeout: 30000, windowsHide: true, cwd, env: { ...process.env, ...env },
});

function nodeJson(code, env = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8", timeout: 30000, windowsHide: true, env: { ...process.env, ...env },
  });
}

test("fresh resolver, binary present: resolver → launcher (--plugin-root) → engine for an unported command, no bin/swarm.mjs start", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "scripts"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.mjs"), BIN_STUB);
    writeFileSync(join(install, "scripts", "swarm.mjs"), ENGINE_FIXTURE);
    const log = processLog(dir);
    writeLauncher(join(install, "bin", "swarm"), log);
    const resolver = resolverCopy(dir);
    const reg = registry(dir, install);
    const r = runNode([resolver, "bin/swarm.mjs", ...UNPORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: join(dir, "home"), SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /engine-ran/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["launcher", "engine"], "resolver → launcher → engine, never bin/swarm.mjs");
    assert.equal(entries[0].exe, join(install, "bin", "swarm"));
    assert.deepEqual(entries[0].argv, ["--plugin-root", install, ...UNPORTED]);
    assert.equal(resolve(entries[1].exe), join(install, "scripts", "swarm.mjs"));
    assert.deepEqual(entries[1].argv, UNPORTED);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fresh resolver, binary present: a ported command runs the launcher with no engine process", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "scripts"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.mjs"), BIN_STUB);
    writeFileSync(join(install, "scripts", "swarm.mjs"), ENGINE_FIXTURE);
    const log = processLog(dir);
    writeLauncher(join(install, "bin", "swarm"), log);
    const resolver = resolverCopy(dir);
    const reg = registry(dir, install);
    const r = runNode([resolver, "bin/swarm.mjs", PORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: join(dir, "home"), SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /launcher-ported/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["launcher"], "a ported command starts no engine process");
    assert.deepEqual(entries[0].argv, ["--plugin-root", install, PORTED]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("binary absent: resolver falls back to node bin/swarm.mjs", () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.mjs"), BIN_STUB);
    const log = processLog(dir);
    const resolver = resolverCopy(dir);
    const reg = registry(dir, install);
    const r = runNode([resolver, "bin/swarm.mjs", ...UNPORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: join(dir, "home"), SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /bin-swarm-ran/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["bin-swarm"]);
    assert.equal(resolve(entries[0].exe), join(install, "bin", "swarm.mjs"));
    assert.deepEqual(entries[0].argv, UNPORTED);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pre-upgrade resolver copy, binary present, ported command: bin/swarm.mjs → launcher with --plugin-root, engine graph never loaded", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = realBinInstall(dir);
    const log = processLog(dir);
    writeLauncher(join(install, "bin", "swarm"), log);
    const stale = join(dir, "userbin", "swarm-resolver.mjs");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, STALE_RESOLVER);
    const reg = registry(dir, install);
    const r = runNode([stale, "bin/swarm.mjs", PORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: join(dir, "home"), SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /launcher-ported/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["stale-resolver", "bin-swarm", "launcher"], "bin/swarm.mjs hands off before importing the engine graph");
    assert.deepEqual(entries[2].argv, ["--plugin-root", install, PORTED]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pre-upgrade resolver copy, binary present, unported command: node bin/swarm.mjs → launcher (--plugin-root) → engine from the install root", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = realBinInstall(dir);
    const log = processLog(dir);
    writeLauncher(join(install, "bin", "swarm"), log);
    const stale = join(dir, "userbin", "swarm-resolver.mjs");
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, STALE_RESOLVER);
    const reg = registry(dir, install);
    const r = runNode([stale, "bin/swarm.mjs", ...UNPORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: join(dir, "home"), SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /engine-ran/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["stale-resolver", "bin-swarm", "launcher", "engine"]);
    assert.deepEqual(entries[2].argv, ["--plugin-root", install, ...UNPORTED]);
    assert.equal(resolve(entries[3].exe), join(install, "scripts", "swarm.mjs"));
    assert.deepEqual(entries[3].argv, UNPORTED);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("read-only install: resolver probes <state-root>/bin/<key>/swarm via production fetchStateDir from the resolved install and the engine runs from the install root", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "scripts"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.mjs"), BIN_STUB);
    writeFileSync(join(install, "scripts", "swarm.mjs"), ENGINE_FIXTURE);
    copyProductionConfig(install);
    const stateRoot = join(dir, "state-root");
    const key = createHash("sha256").update(realpathSync.native(install).replaceAll("\\", "/")).digest("hex").slice(0, 12);
    const log = processLog(dir);
    const published = join(stateRoot, "bin", key, "swarm");
    writeLauncher(published, log);
    const resolver = resolverCopy(dir);
    const reg = registry(dir, install);
    const r = runNode([resolver, "bin/swarm.mjs", ...UNPORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: stateRoot, SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /engine-ran/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["launcher", "engine"], "state-root launcher, not node bin/swarm.mjs");
    assert.equal(entries[0].exe, published);
    assert.deepEqual(entries[0].argv, ["--plugin-root", install, ...UNPORTED]);
    assert.equal(resolve(entries[1].exe), join(install, "scripts", "swarm.mjs"), "engine script resolves from --plugin-root, not the state-root launcher folder");
    assert.deepEqual(entries[1].argv, UNPORTED);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resolver prefers the plugin-tree launcher over the state-root publish and loads no config helper", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "scripts"), { recursive: true });
    mkdirSync(join(install, "src"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.mjs"), BIN_STUB);
    writeFileSync(join(install, "scripts", "swarm.mjs"), ENGINE_FIXTURE);
    const stateRoot = join(dir, "state-root");
    const key = "abcdef123456";
    writeFileSync(join(install, "src", "config.mjs"), CONFIG_FIXTURE(stateRoot, key));
    const log = processLog(dir);
    const local = join(install, "bin", "swarm");
    writeLauncher(local, log);
    writeLauncher(join(stateRoot, "bin", key, "swarm"), log);
    const resolver = resolverCopy(dir);
    const reg = registry(dir, install);
    const r = runNode([resolver, "bin/swarm.mjs", PORTED], { cwd: dir, env: { SWARM_PLUGIN_REGISTRY: reg, SWARM_HOME: join(dir, "home"), SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["launcher"]);
    assert.equal(entries[0].exe, local);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("win32 launcher probe: resolver picks bin/swarm.exe then <state-root>/bin/<key>/swarm.exe with --plugin-root argv", () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.exe"), "");
    const bare = join(dir, "bare");
    mkdirSync(join(bare, "src"), { recursive: true });
    const stateRoot = join(dir, "state-root");
    const key = "fedcba654321";
    mkdirSync(join(stateRoot, "bin", key), { recursive: true });
    writeFileSync(join(stateRoot, "bin", key, "swarm.exe"), "");
    writeFileSync(join(bare, "src", "config.mjs"), CONFIG_FIXTURE(stateRoot, key));
    const regLocal = registry(dir, install);
    const regBare = join(dir, "bare-registry.json");
    writeJson(regBare, { plugins: { [KEY]: [{ scope: "user", installPath: bare, lastUpdated: "2026-09-09T00:00:00Z" }] } });
    const log = processLog(dir);
    const code = `const mod = await import(${JSON.stringify(pathToFileURL(RESOLVER_SRC).href)});
if (typeof mod.runResolver !== "function") { process.stdout.write(JSON.stringify({ error: "resolver has no runResolver export" })); process.exit(0); }
const calls = [];
const spawn = (cmd, args, opts) => { calls.push({ cmd, args, stdio: opts.stdio }); return { status: 0 }; };
const base = { SWARM_HOME: ${JSON.stringify(join(dir, "home"))}, SWARM_TEST_PROCESS_LOG: ${JSON.stringify(log)} };
const first = await mod.runResolver({ argv: ["bin/swarm.mjs", "version"], env: { ...base, SWARM_PLUGIN_REGISTRY: ${JSON.stringify(regLocal)} }, platform: "win32", _spawnSync: spawn });
const second = await mod.runResolver({ argv: ["bin/swarm.mjs", "version"], env: { ...base, SWARM_PLUGIN_REGISTRY: ${JSON.stringify(regBare)} }, platform: "win32", _spawnSync: spawn });
process.stdout.write(JSON.stringify({ first, second, calls }));`;
    const r = nodeJson(code, { SWARM_TEST_PROCESS_LOG: log });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().startsWith("{"), `expected JSON from resolver probe: ${r.stdout}${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error, undefined, out.error);
    assert.equal(out.first, 0);
    assert.equal(out.calls[0].cmd, join(install, "bin", "swarm.exe"));
    assert.deepEqual(out.calls[0].args, ["--plugin-root", install, "version"]);
    assert.equal(out.calls[0].stdio, "inherit");
    assert.equal(out.second, 0);
    assert.equal(out.calls[1].cmd, join(stateRoot, "bin", key, "swarm.exe"));
    assert.deepEqual(out.calls[1].args, ["--plugin-root", bare, "version"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bin/swarm.mjs win32 probe: plugin-tree swarm.exe then state-root swarm.exe, spawns with --plugin-root and stdio inherit; fallback imports the engine", () => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    writeFileSync(join(install, "bin", "swarm.exe"), "");
    const stateRoot = join(dir, "state-root");
    const key = "fedcba654321";
    mkdirSync(join(stateRoot, "bin", key), { recursive: true });
    writeFileSync(join(stateRoot, "bin", key, "swarm.exe"), "");
    const home = join(dir, "home");
    const bare = join(dir, "bare");
    mkdirSync(join(bare, "bin"), { recursive: true });
    const code = `const mod = await import(${JSON.stringify(pathToFileURL(BIN_SRC).href)});
if (typeof mod.runCli !== "function") { process.stdout.write(JSON.stringify({ error: "bin/swarm.mjs has no runCli export" })); process.exit(0); }
const calls = [];
const spawn = (cmd, args, opts) => { calls.push({ cmd, args, stdio: opts.stdio, swm: opts.env.SWARM_HOME }); return { status: 0 }; };
const env = { ...process.env, SWARM_HOME: ${JSON.stringify(home)} };
const first = await mod.runCli({ pluginRoot: ${JSON.stringify(install)}, argv: ["version"], env, platform: "win32", _spawnSync: spawn });
const second = await mod.runCli({ pluginRoot: ${JSON.stringify(bare)}, argv: ["version"], env, platform: "win32", _spawnSync: spawn, _fetchStateDir: () => ({ stateRoot: ${JSON.stringify(stateRoot)}, key: ${JSON.stringify(key)} }) });
let engineImported = false;
const third = await mod.runCli({ pluginRoot: ${JSON.stringify(bare)}, argv: ["status"], env, platform: "win32", _spawnSync: () => { throw new Error("must not spawn"); }, _importEngine: async () => { engineImported = true; return { main: async () => 7 }; } });
process.stdout.write(JSON.stringify({ first, second, third, engineImported, calls }));`;
    const r = nodeJson(code);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().startsWith("{"), `expected JSON from bin probe: ${r.stdout}${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error, undefined, out.error);
    assert.deepEqual([out.first, out.second, out.third], [0, 0, 7]);
    assert.equal(out.engineImported, true);
    assert.equal(out.calls[0].cmd, join(install, "bin", "swarm.exe"));
    assert.deepEqual(out.calls[0].args, ["--plugin-root", install, "version"]);
    assert.equal(out.calls[0].stdio, "inherit");
    assert.equal(out.calls[0].swm, home);
    assert.equal(out.calls[1].cmd, join(stateRoot, "bin", key, "swarm.exe"));
    assert.deepEqual(out.calls[1].args, ["--plugin-root", bare, "version"]);
    assert.equal(out.calls.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bin/swarm.mjs fallback without a launcher dynamically imports and runs the engine", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = realBinInstall(dir);
    const log = processLog(dir);
    const home = join(dir, "home");
    const r = runNode([join(install, "bin", "swarm.mjs"), ...UNPORTED], { cwd: dir, env: { SWARM_HOME: home, SWARM_TEST_PROCESS_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /engine-ran/);
    const entries = readLog(log);
    assert.deepEqual(entries.map((e) => e.role), ["bin-swarm", "fetchStateDir", "engine"]);
    assert.equal(entries[2].file, pathToFileURL(join(install, "scripts", "swarm.mjs")).href);
    assert.equal(entries[2].swm, home);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("relative SWARM_HOME from inside and outside the plugin tree resolves one absolute root and forwards SWARM_HOME=<absolute>", { skip: POSIX_ONLY }, () => {
  const dir = tmp();
  try {
    const install = realBinInstall(dir);
    const logA = processLog(dir);
    const logB = join(dir, "processes-b.jsonl");
    writeFileSync(logB, "");
    writeLauncher(join(install, "bin", "swarm"), logA);
    const outside = join(dir, "elsewhere");
    mkdirSync(outside, { recursive: true });
    const baseEnv = { SWARM_HOME: "relative-home", SWARM_TEST_PROCESS_LOG: logA };
    const fromInside = runNode([join(install, "bin", "swarm.mjs"), ...UNPORTED], { cwd: install, env: baseEnv });
    const fromOutside = runNode([join(install, "bin", "swarm.mjs"), ...UNPORTED], { cwd: outside, env: { ...baseEnv, SWARM_TEST_PROCESS_LOG: logB } });
    assert.equal(fromInside.status, 0, fromInside.stderr);
    assert.equal(fromOutside.status, 0, fromOutside.stderr);
    const expected = resolve(install, "relative-home").replaceAll("\\", "/");
    assert.ok(isAbsolute(expected));
    for (const log of [logA, logB]) {
      const entries = readLog(log);
      assert.deepEqual(entries.map((e) => e.role), ["bin-swarm", "launcher", "engine"]);
      assert.equal(entries[1].swm, expected, "launcher receives SWARM_HOME as an absolute path");
      assert.equal(entries[2].swm, expected, "engine receives the same absolute SWARM_HOME");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the four SWARM_HOME readers call the shared swarmHome() from src/config.mjs", () => {
  const files = ["../hooks/dispatch-gate.mjs", "../hooks/agent-nudge.mjs", "../hooks/workflow-nudge.mjs", "../statusline/swarm-statusline.mjs"];
  for (const rel of files) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    assert.match(src, /import\s*\{[^}]*\bswarmHome\b[^}]*\}\s*from\s*["']\.\.\/src\/config\.mjs["']/, `${rel} must import swarmHome from src/config.mjs`);
    assert.doesNotMatch(src, /process\.env\.SWARM_HOME\s*\|\|/, `${rel} must not duplicate the SWARM_HOME default`);
  }
});

test("swarm install refreshes a stale resolver copy", async () => {
  const dir = tmp();
  try {
    const home = join(dir, "home");
    mkdirSync(home);
    const userBin = join(home, ".local", "bin");
    mkdirSync(userBin, { recursive: true });
    const resolverCopyPath = join(userBin, "swarm-resolver.mjs");
    writeFileSync(resolverCopyPath, STALE_RESOLVER);
    const r = await runCliInProcess(["install"], { cwd: dir, env: { ...process.env, HOME: home, USERPROFILE: home, SWARM_HOME: join(home, "swarm-home") } });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(readFileSync(resolverCopyPath).equals(readFileSync(RESOLVER_SRC)), "install must refresh the resolver copy");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("platform home default: POSIX account home fallback and Windows USERPROFILE", () => {
  const dir = tmp();
  try {
    const env = { ...process.env };
    delete env.HOME;
    delete env.SWARM_HOME;
    if (process.platform === "win32") env.USERPROFILE = join(dir, "profile");
    else delete env.USERPROFILE;
    const code = `const { stateRootFor } = await import(${JSON.stringify(pathToFileURL(BIN_SRC).href)});
const os = await import("node:os");
if (typeof stateRootFor !== "function") { process.stdout.write(JSON.stringify({ error: "no stateRootFor export" })); process.exit(0); }
process.stdout.write(JSON.stringify({ home: stateRootFor(${JSON.stringify(process.platform === "win32" ? "C:/plugin" : "/plugin")}, {}), account: os.userInfo().homedir, profile: process.env.USERPROFILE }));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30000, windowsHide: true, env });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.trim().startsWith("{"), `expected JSON from state-root probe: ${r.stdout}${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.error, undefined, out.error);
    const expected = process.platform === "win32" ? join(env.USERPROFILE, ".swarm") : join(out.account, ".swarm");
    assert.equal(out.home.replaceAll("\\", "/").toLowerCase(), expected.replaceAll("\\", "/").toLowerCase());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resolver entry guard follows a symlink and behaves as when run directly", (t) => {
  const dir = tmp();
  try {
    const real = resolverCopy(dir);
    const link = join(dir, "linked-resolver.mjs");
    if (!symlinkOrSkip(t, real, link)) return;
    const missingRegistry = join(dir, "missing-installed_plugins.json");
    const env = { SWARM_PLUGIN_REGISTRY: missingRegistry };
    const direct = runNode([real, "bin/swarm.mjs"], { cwd: dir, env });
    const linked = runNode([link, "bin/swarm.mjs"], { cwd: dir, env });
    assert.equal(direct.status, 1, direct.stderr);
    assert.match(direct.stderr, /not installed/);
    assert.equal(linked.status, direct.status, linked.stderr);
    assert.equal(linked.stderr, direct.stderr);
    assert.equal(linked.stdout, direct.stdout);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bin/swarm.mjs entry guard follows a symlink and behaves as when run directly", (t) => {
  const dir = tmp();
  try {
    const install = join(dir, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "scripts"), { recursive: true });
    copyFileSync(BIN_SRC, join(install, "bin", "swarm.mjs"));
    writeFileSync(join(install, "scripts", "swarm.mjs"), ENGINE_FIXTURE);
    copyProductionConfig(install);
    const link = join(dir, "linked-swarm.mjs");
    if (!symlinkOrSkip(t, join(install, "bin", "swarm.mjs"), link)) return;
    const logDirect = processLog(dir);
    const logLinked = join(dir, "processes-linked.jsonl");
    writeFileSync(logLinked, "");
    const home = join(dir, "home");
    const env = { SWARM_HOME: home };
    const direct = runNode([join(install, "bin", "swarm.mjs"), ...UNPORTED], { cwd: dir, env: { ...env, SWARM_TEST_PROCESS_LOG: logDirect } });
    const linked = runNode([link, ...UNPORTED], { cwd: dir, env: { ...env, SWARM_TEST_PROCESS_LOG: logLinked } });
    assert.equal(direct.status, 0, direct.stderr);
    assert.match(direct.stdout, /engine-ran/);
    assert.equal(linked.status, direct.status, linked.stderr);
    assert.equal(linked.stdout, direct.stdout);
    assert.deepEqual(readLog(logLinked).map((e) => e.role), readLog(logDirect).map((e) => e.role));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
