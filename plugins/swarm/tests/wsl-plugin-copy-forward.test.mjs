import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fetchStateDir } from "../src/config.mjs";
import { handleExec } from "../src/wsl/exec.mjs";
import { install, shimText } from "../src/wsl/lifecycle.mjs";
import { shq } from "../src/wsl/distro.mjs";
import { winToWsl } from "../src/wsl/paths.mjs";
import { defaultProbes } from "../src/wsl/doctor.mjs";
import { MARKER, PLUGIN_DIR, ensurePluginCopy, pluginIdentity } from "../src/wsl/plugin-copy.mjs";
import { AGY_PENDING, AGY_VERSION, PENDING, decliningStartFetch, fixture, stubStartFetch } from "./helpers/wsl-exec-fixture.mjs";
import { backdatePending, processRunning, processUp, waitFor, writeLockRecord } from "./helpers/plugin-copy-fixture.mjs";

const COPY_ROOT = "~/.swarm/plugin";
const copyRoot = () => join(homedir(), ".swarm", "plugin");
const copyFor = (identity) => join(copyRoot(), identity);
const UNIT_FILE = () => join(homedir(), ".config", "systemd", "user", "swarm-service.service");
const SHIM_FILE = () => join(homedir(), ".local", "bin", "swarm-service");

// Every test owns the isolated copy root; a shared HOME otherwise leaks a unit or a copy forward.
function resetCopies() {
  rmSync(copyRoot(), { recursive: true, force: true });
  rmSync(UNIT_FILE(), { force: true });
  rmSync(SHIM_FILE(), { force: true });
}

function pluginTree(f, version) {
  writeFileSync(join(f.pluginRoot, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), `// ${version}\n`);
  return pluginIdentity(f.pluginRoot);
}

function configWith(f, providers) {
  writeFileSync(f.configPath, JSON.stringify({
    allowedRoots: [f.base],
    wsl: { distro: "test", cloneRoot: "~/clones" },
    ...(providers && { providers }),
  }));
}

// The forwarded request, with the one-object fetch seam injected through handleExec's options.
async function forward(f, { version, startFetch, spawnEngine } = {}) {
  const lines = [];
  const code = await handleExec(
    { cmd: "models", argv: [], cwd: f.logical, version, pluginRoot: f.pluginRoot, configPath: f.configPath, sessionId: null, repos: [] },
    {
      emit: (line) => lines.push(line),
      toLocal: (p) => p,
      inPlace: () => false,
      spawnEngine: spawnEngine ?? (async () => 0),
      ...(startFetch && { _startFetch: startFetch }),
    },
  );
  return { code, lines };
}

function counting(stub = stubStartFetch) {
  const calls = [];
  const fn = (args) => { calls.push(args); return stub(args); };
  fn.calls = calls;
  return fn;
}

function snapshot(dir) {
  const out = {};
  const walk = (current, prefix = "") => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out[rel] = `${statSync(full).size}:${Math.trunc(statSync(full).mtimeMs)}`;
    }
  };
  walk(dir);
  return out;
}

function treeBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    total += entry.isDirectory() ? treeBytes(full) : statSync(full).size;
  }
  return total;
}

// A fresh direct copy with an explicit version, so pruning order is deterministic by name.
function makeCopy(f, version, start = stubStartFetch) {
  mkdirSync(join(f.pluginRoot, "scripts"), { recursive: true });
  mkdirSync(join(f.pluginRoot, "bin"), { recursive: true });
  writeFileSync(join(f.pluginRoot, "package.json"), JSON.stringify({ version }));
  writeFileSync(join(f.pluginRoot, "scripts", "swarm.mjs"), `// ${version}\n`);
  writeFileSync(join(f.pluginRoot, "bin", "swarm.mjs"), `// shim entry ${version}\n`);
  return ensurePluginCopy(f.pluginRoot, version, COPY_ROOT, { _startFetch: start });
}

function writeInstalledCopy(copy) {
  // The unit and shim are distro files, so their paths are spelled with `/` even when the copy
  // lives on a Windows host: a `\` inside a POSIX shell word is an escape, not a separator.
  const distro = (path) => path.replace(/\\/g, "/");
  mkdirSync(dirname(UNIT_FILE()), { recursive: true });
  mkdirSync(dirname(SHIM_FILE()), { recursive: true });
  writeFileSync(UNIT_FILE(), [
    "[Service]",
    `ExecStart="/usr/bin/node" "${distro(join(copy, "scripts", "swarm.mjs"))}" service run`,
    "",
  ].join("\n"));
  writeFileSync(SHIM_FILE(), shimText({ node: "/usr/bin/node", entry: distro(join(copy, "bin", "swarm.mjs")), home: homedir() }));
}

test("a changed plugin identity re-syncs the copy before dispatch", async () => {
  resetCopies();
  const f = fixture();
  const first = pluginTree(f, "1.0.0");
  const spawned = [];
  const spawnEngine = async ({ args }) => {
    spawned.push({ copy: basename(dirname(dirname(args[0]))), engine: readFileSync(args[0], "utf8") });
    return 0;
  };
  const start = counting();
  await forward(f, { version: first, startFetch: start, spawnEngine });
  const second = pluginTree(f, "1.0.1");
  await forward(f, { version: second, startFetch: start, spawnEngine });
  await forward(f, { version: second, startFetch: start, spawnEngine });

  deepEqual(spawned.map((entry) => entry.engine), ["// 1.0.0\n", "// 1.0.1\n", "// 1.0.1\n"]);
  equal(spawned[2].copy, second, "the matching request reuses the copy made for it");
  equal(start.calls.length, 2, "one fetch start per identity, none for a reused copy");
  equal(existsSync(join(copyFor(second), MARKER)), true);
});

test("repeated forwards inside the backoff serve the same pending tree and start no fetch", async () => {
  resetCopies();
  const f = fixture();
  const version = pluginTree(f, "2.0.0");
  const start = counting(decliningStartFetch);
  const engines = [];
  const spawnEngine = async ({ args }) => { engines.push(args[0]); return 0; };
  await forward(f, { version, startFetch: start, spawnEngine });

  const copy = copyFor(version);
  ok(existsSync(join(copy, PENDING)));
  equal(existsSync(join(copy, MARKER)), false, "a fetch that has not landed is not complete");
  const record = JSON.parse(readFileSync(join(copy, PENDING), "utf8"));
  const state = fetchStateDir(copy);
  equal(record.fetchDir, state.fetchDir);
  equal(record.stateRoot, state.stateRoot);
  equal(record.key, state.key);

  writeFileSync(join(copy, "keep-sentinel"), "kept\n");
  const before = snapshot(copy);
  await forward(f, { version, startFetch: start, spawnEngine });
  await forward(f, { version, startFetch: start, spawnEngine });

  equal(start.calls.length, 1, "one fetch start in the whole backoff");
  deepEqual(engines, [join(copy, "scripts", "swarm.mjs"), join(copy, "scripts", "swarm.mjs"), join(copy, "scripts", "swarm.mjs")],
    "every forward is served from the pending copy's engine");
  deepEqual(snapshot(copy), before, "the pending tree is returned untouched");
  equal(readFileSync(join(copy, "keep-sentinel"), "utf8"), "kept\n", "the tree was never re-copied");
});

test("an expired backoff starts exactly one retry with the recorded fetch-dir and the explicit contract", async () => {
  resetCopies();
  const f = fixture();
  const version = pluginTree(f, "3.0.0");
  const start = counting(decliningStartFetch);
  await forward(f, { version, startFetch: start });

  const copy = copyFor(version);
  const file = join(copy, PENDING);
  const record = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...record, attempt: 0 }));

  await Promise.all([
    forward(f, { version, startFetch: start }),
    forward(f, { version, startFetch: start }),
  ]);

  equal(start.calls.length, 2, "one retry; the loser in the same bucket starts nothing");
  const retry = start.calls[1];
  deepEqual(Object.keys(retry).sort(),
    ["copy", "fetchDir", "identity", "manifest", "nodePath", "publishFallback", "publishPrimary", "stateRoot"]);
  equal(retry.fetchDir, record.fetchDir, "the retry passes the recorded fetch-dir unchanged");
  equal(retry.stateRoot, record.stateRoot);
  equal(retry.manifest, join(copy, "bin", "release.json"));
  equal(retry.publishPrimary, join(copy, "bin", "swarm"));
  equal(retry.publishFallback, join(record.stateRoot, "bin", record.key, "swarm"));
  equal(retry.copy, copy);
  equal(retry.identity, version);
  equal(retry.nodePath, process.execPath);
  ok(JSON.parse(readFileSync(file, "utf8")).attempt > 0, "the retry rewrites the attempt clock");
});

test("a marked copy whose launcher disappeared re-enters the shared retry without a re-copy", async () => {
  resetCopies();
  const f = fixture();
  const version = pluginTree(f, "4.0.0");
  const start = counting(stubStartFetch);
  await forward(f, { version, startFetch: start });
  const copy = copyFor(version);
  ok(existsSync(join(copy, MARKER)));
  writeFileSync(join(copy, "keep-sentinel"), "kept\n");

  rmSync(join(copy, "bin", "swarm"));
  await forward(f, { version, startFetch: start });

  equal(start.calls.length, 2, "the degraded copy starts exactly one shared retry");
  equal(start.calls[1].copy, copy);
  equal(existsSync(join(copy, "keep-sentinel")), true, "the tree was not replaced by a re-copy");
  ok(existsSync(join(copy, MARKER)));
  ok(existsSync(join(copy, "bin", "swarm")));
  equal(existsSync(join(copy, PENDING)), false, "the completed retry removes the pending stamp");
});

const POSIX = { skip: process.platform === "win32" && "the probe runs through a POSIX shell" };

test("the doctor reports a marked copy without a launcher and never spawns", POSIX, () => {
  resetCopies();
  const version = pluginIdentity(PLUGIN_DIR);
  const copy = copyFor(version);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, MARKER), `${version}\n`);
  const shell = (distro, script) => spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, HOME: homedir() } });
  const probes = defaultProbes({ wsl: { distro: "test" } }, { wsl: shell });

  const marked = probes.pluginCopyVersion();
  equal(marked.ok, false);
  match(marked.detail, /no executable bin\/swarm/);
  equal(existsSync(join(copy, "bin")), false, "the probe wrote nothing — it starts no fetch");

  rmSync(join(copy, MARKER));
  writeFileSync(join(copy, PENDING), JSON.stringify({ attempt: 0 }));
  const pending = probes.pluginCopyVersion();
  equal(pending.ok, false);
  match(pending.detail, /pending/);
});

test("the default starter runs the absolute copy script from an unrelated cwd", POSIX, async () => {
  resetCopies();
  const f = fixture();
  const version = "8.0.0";
  const marker = join(f.base, "fetch-argv.txt");
  mkdirSync(join(f.pluginRoot, "bin"), { recursive: true });
  writeFileSync(join(f.pluginRoot, "bin", "fetch-binary.sh"), [
    "#!/bin/sh",
    '{ echo "$0"; for a in "$@"; do echo "$a"; done; } > "$SWARM_FIXTURE_ARGV"',
    "",
  ].join("\n"), { mode: 0o755 });
  const copy = copyFor(version);
  const previous = process.cwd();
  process.chdir("/");
  try {
    process.env.SWARM_FIXTURE_ARGV = marker;
    ensurePluginCopy(f.pluginRoot, version, COPY_ROOT);
  } finally {
    process.chdir(previous);
    delete process.env.SWARM_FIXTURE_ARGV;
  }

  ok(await waitFor(() => existsSync(marker)), "the starter runs and records its arguments");
  const lines = readFileSync(marker, "utf8").trim().split("\n");
  const record = JSON.parse(readFileSync(join(copy, PENDING), "utf8"));
  equal(lines[0], join(copy, "bin", "fetch-binary.sh"), "the script is spawned by its absolute copy path");
  deepEqual(lines.slice(1), [
    record.fetchDir,
    record.stateRoot,
    join(copy, "bin", "release.json"),
    join(copy, "bin", "swarm"),
    join(record.stateRoot, "bin", record.key, "swarm"),
    copy,
    version,
    process.execPath,
  ], "the eight explicit fetch arguments reach the starter");
});

test("a slow in-distro release does not delay the forwarded request", async () => {
  resetCopies();
  const f = fixture();
  const version = pluginTree(f, "6.0.0");
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  let started = false;
  const slow = (args) => {
    started = true;
    setTimeout(() => {
      stubStartFetch(args);
      writeFileSync(join(args.copy, MARKER), `${args.identity}\n`);
      rmSync(join(args.copy, PENDING), { force: true });
      release();
    }, 250);
  };

  const at = Date.now();
  await forward(f, { version, startFetch: slow });
  const elapsed = Date.now() - at;

  ok(started);
  ok(elapsed < 250, `the request returned in ${elapsed}ms, before the download finished`);
  const copy = copyFor(version);
  ok(existsSync(join(copy, PENDING)), "the request never waits on the fetch");
  equal(existsSync(join(copy, MARKER)), false);

  await released;
  ok(existsSync(join(copy, MARKER)));
  equal(existsSync(join(copy, PENDING)), false);
});

test("a provider-gated copy carries its request before the spawn and completes once", async () => {
  resetCopies();
  const f = fixture();
  configWith(f, { antigravity: { enabled: true } });
  const version = pluginTree(f, "7.0.0");
  const seen = [];
  const declining = (args) => seen.push({ requested: existsSync(join(args.copy, AGY_PENDING)), args });
  await forward(f, { version, startFetch: declining });

  const copy = copyFor(version);
  equal(seen.length, 1);
  equal(seen[0].requested, true, "the request is written before the fetch spawns");
  deepEqual(JSON.parse(readFileSync(join(copy, AGY_PENDING), "utf8")), { identity: version, copy });

  const file = join(copy, PENDING);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), attempt: 0 }));
  let completions = 0;
  const publishing = (args) => {
    if (existsSync(join(args.copy, AGY_PENDING))) completions += 1;
    stubStartFetch(args);
  };
  await forward(f, { version, startFetch: publishing });

  equal(completions, 1, "completion runs once when the launcher lands");
  deepEqual(JSON.parse(readFileSync(join(copy, AGY_VERSION), "utf8")), { identity: version, complete: true });
  ok(existsSync(join(copy, MARKER)));
});

test("a disabled provider writes no completion request", async () => {
  resetCopies();
  const f = fixture();
  const version = pluginTree(f, "7.1.0");
  const start = counting(decliningStartFetch);
  await forward(f, { version, startFetch: start });

  equal(start.calls.length, 1);
  equal(existsSync(join(copyFor(version), AGY_PENDING)), false);
  equal(existsSync(join(copyFor(version), AGY_VERSION)), false);
});

test("a copy a live process runs is kept until it exits, then pruned", async (t) => {
  resetCopies();
  const f = fixture();
  const old = makeCopy(f, "5.0.0");
  makeCopy(f, "5.0.1");
  writeFileSync(join(old, "bin", "swarm.mjs"), "setTimeout(() => {}, 60000);\n");
  const child = spawn(process.execPath, [join(old, "bin", "swarm.mjs")], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  ok(await waitFor(() => processRunning(child.pid, old)), "the copy's shim process is up before the prune");

  const current = makeCopy(f, "5.0.2");
  ok(existsSync(old), "a live shim-launched process keeps its copy");
  ok(existsSync(copyFor("5.0.1")));

  const closed = once(child, "close");
  child.kill("SIGTERM");
  await closed;

  const next = makeCopy(f, "5.0.3");
  equal(existsSync(old), false, "the copy is pruned once its last process exits");
  equal(existsSync(copyFor("5.0.1")), false);
  ok(existsSync(current));
  ok(existsSync(next));
});

test("a live engine running scripts/swarm.mjs keeps its copy until it exits", async (t) => {
  resetCopies();
  const f = fixture();
  const old = makeCopy(f, "5.1.0");
  makeCopy(f, "5.1.1");
  writeFileSync(join(old, "scripts", "swarm.mjs"), "setTimeout(() => {}, 60000);\n");
  const child = spawn(process.execPath, [join(old, "scripts", "swarm.mjs")], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  ok(await waitFor(() => processRunning(child.pid, old)), "the copy's engine process is up before the prune");

  const current = makeCopy(f, "5.1.2");
  ok(existsSync(old), "an engine runs from the older copy");

  const closed = once(child, "close");
  child.kill("SIGTERM");
  await closed;

  const next = makeCopy(f, "5.1.3");
  equal(existsSync(old), false);
  ok(existsSync(current));
  ok(existsSync(next));
});

test("five failed forwarded upgrades retain only the keep-set plus the newest pending copy", async () => {
  resetCopies();
  const f = fixture();
  const unitCopy = makeCopy(f, "2.0.0");
  writeInstalledCopy(unitCopy);
  const start = counting(decliningStartFetch);

  let last;
  for (let i = 1; i <= 4; i += 1) {
    last = pluginTree(f, `3.0.${i}`);
    const { code } = await forward(f, { version: last, startFetch: start });
    equal(code, 0);
    backdatePending(copyFor(last));
  }
  // At the last prune the .synced.json record still names the previous upgrade.
  const previous = JSON.parse(readFileSync(join(copyRoot(), ".synced.json"), "utf8"));
  const previousId = Object.values(previous)[0].identity;
  last = pluginTree(f, "3.0.5");
  equal((await forward(f, { version: last, startFetch: start })).code, 0);

  const kept = readdirSync(copyRoot(), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.includes(".tmp-"))
    .map((entry) => entry.name)
    .sort();

  deepEqual(kept, [basename(unitCopy), previousId, last].sort(),
    "the installed copy, the .synced.json identity and the newest pending copy only");
  equal(existsSync(join(unitCopy, "scripts", "swarm.mjs")), true, "the unit's ExecStart target survives");
  equal(existsSync(join(unitCopy, "bin", "swarm.mjs")), true, "the shim's launcher survives");
  equal(start.calls.length, 5, "one fetch start per upgrade, never one per request");

  // The measured retention the plan's `## Results` records: five failed upgrades must
  // retain far less than five full trees, and one in-distro download per upgrade.
  const downloads = start.calls.length;
  const retainedBytes = kept.reduce((sum, name) => sum + treeBytes(join(copyRoot(), name)), 0);
  const oneTree = treeBytes(join(copyRoot(), last));
  process.stdout.write(`retention: copies=${kept.length} bytes=${retainedBytes} downloads=${downloads}\n`);
  ok(retainedBytes >= oneTree, "the retained set includes the newest pending tree");
  ok(retainedBytes <= 3 * oneTree, `five failed upgrades retained ${retainedBytes} bytes, more than three trees`);
});

test("a live fetch lock protects a superseded pending copy; a dead owner's does not", async (t) => {
  resetCopies();
  const f = fixture();
  const start = counting(decliningStartFetch);
  const first = makeCopy(f, "4.0.0", start);
  const record = JSON.parse(readFileSync(join(first, PENDING), "utf8"));

  const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => { if (owner.exitCode === null) owner.kill("SIGKILL"); });
  ok(await waitFor(() => processUp(owner.pid)), "the lock owner is up before the prune");
  writeLockRecord(record.fetchDir, owner.pid);

  const second = makeCopy(f, "4.0.1", start);
  ok(existsSync(first), "a pending copy whose fetch holds a live lock survives pruning");
  ok(existsSync(second));

  const closed = once(owner, "close");
  owner.kill("SIGTERM");
  await closed;

  backdatePending(first);
  backdatePending(second);
  const third = makeCopy(f, "4.0.2", start);
  equal(existsSync(first), false, "the dead owner's lock no longer protects the tree");
  equal(existsSync(second), false, "an unlocked superseded pending copy is pruned");
  ok(existsSync(third));
});
