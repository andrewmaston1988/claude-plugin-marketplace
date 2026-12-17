// Fixtures and helpers for the installed `swarm` chain tests.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const RESOLVER_SRC = fileURLToPath(new URL("../../statusline/resolver.mjs", import.meta.url));
export const BIN_SRC = fileURLToPath(new URL("../../bin/swarm.mjs", import.meta.url));
export const KEY = "swarm@andrewmaston1988-claude-plugins";
export const PORTED = "version";
export const UNPORTED = ["status", "run-does-not-exist"];
export const POSIX_ONLY = process.platform === "win32" && "fake launcher scripts are executable on POSIX only";

// Physical path: macOS temp dirs sit under the /var -> /private/var symlink, and Node reports a
// module's physical location, so a logical tmp path would never match what the engine sees.
export const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "swarm-cli-launcher-")));

export function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

export function registry(dir, installPath) {
  const path = join(dir, "installed_plugins.json");
  writeJson(path, { plugins: { [KEY]: [{ scope: "user", installPath, lastUpdated: "2026-09-09T00:00:00Z" }] } });
  return path;
}

export function processLog(dir) {
  const path = join(dir, "processes.jsonl");
  writeFileSync(path, "");
  return path;
}

export function readLog(path) {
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
export function writeLauncher(launcherPath) {
  mkdirSync(dirname(launcherPath), { recursive: true });
  const body = join(`${launcherPath}.fake.mjs`);
  writeFileSync(body, LAUNCHER_BODY);
  writeFileSync(launcherPath, `#!/bin/sh\nexport SWARM_FAKE_LAUNCHER="${launcherPath}"\nexec "${process.execPath}" "${body}" "$@"\n`);
  chmodSync(launcherPath, 0o755);
}

export const ENGINE_FIXTURE = `import { appendFileSync } from "node:fs";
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

export const BIN_STUB = `#!/usr/bin/env node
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

export const CONFIG_FIXTURE = (stateRoot, key) => `import { appendFileSync } from "node:fs";
export function swarmHome(env = process.env) { return env.SWARM_HOME || ${JSON.stringify(stateRoot)}; }
export function fetchStateDir(pluginRoot, env = process.env) {
  appendFileSync(process.env.SWARM_TEST_PROCESS_LOG, JSON.stringify({ role: "fetchStateDir", pluginRoot, swm: env.SWARM_HOME }) + "\\n");
  return { stateRoot: ${JSON.stringify(stateRoot)}, key: ${JSON.stringify(key)}, fetchDir: ${JSON.stringify(join(stateRoot, "fetch", key))} };
}
`;

export const STALE_RESOLVER = `#!/usr/bin/env node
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

export function resolverCopy(dir) {
  const path = join(dir, "userbin", "swarm-resolver.mjs");
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(RESOLVER_SRC, path);
  return path;
}

const CONFIG_SOURCES = ["config.mjs", "config-home.mjs", "config-leaf-checks.mjs", "leaf-plugins.mjs", "leaf-mcp.mjs"];
export function copyProductionConfig(install) {
  mkdirSync(join(install, "src"), { recursive: true });
  for (const name of CONFIG_SOURCES) {
    copyFileSync(fileURLToPath(new URL(`../../src/${name}`, import.meta.url)), join(install, "src", name));
  }
}

export function symlinkOrSkip(t, target, link) {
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
export function realBinInstall(dir, name = "install") {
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

export const runNode = (args, { env = {}, cwd } = {}) => spawnSync(process.execPath, args, {
  encoding: "utf8", timeout: 30000, windowsHide: true, cwd, env: { ...process.env, ...env },
});

export function nodeJson(code, env = {}) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8", timeout: 30000, windowsHide: true, env: { ...process.env, ...env },
  });
}
