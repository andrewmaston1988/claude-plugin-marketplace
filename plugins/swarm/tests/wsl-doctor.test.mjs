import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { deepEqual, equal, ok } from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automountDisabled, defaultProbes, fetchLogPair, runDoctor } from "../src/wsl/doctor.mjs";
import { fetchStateDir, loadConfig } from "../src/config.mjs";
import { pluginIdentity } from "../src/wsl/plugin-copy.mjs";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));
const POSIX_ONLY = { skip: process.platform === "win32" && "the distro probe text needs a POSIX sh" };

const pass = async () => ({ ok: true, detail: "fine" });
const fail = async () => ({ ok: false, detail: "broken" });

function rig(overrides = {}) {
  return {
    unitActive: pass,
    linger: pass,
    portFromWindows: pass,
    token: pass,
    node22: pass,
    git: pass,
    claudeSignedIn: pass,
    providers: ["codex", "ollama"],
    provider: pass,
    pluginCopyVersion: pass,
    agyPluginInDistro: pass,
    fetchState: pass,
    cloneRootExt4: pass,
    treeRootExt4: pass,
    mountRoot: pass,
    automountOff: pass,
    overridesResolve: pass,
    ...overrides,
  };
}

// A distro that runs the probe text for real under this test's HOME, so the registration record,
// markers and launcher bits on disk are exactly what the probe sees.
function shellDistro(home) {
  return (_distro, script) => {
    const r = spawnSync("sh", ["-c", script], { encoding: "utf8", env: { ...process.env, HOME: home } });
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

test("doctor names every failing check", async () => {
  const results = await runDoctor(rig({
    linger: fail,
    git: fail,
    provider: async (id) => (id === "ollama" ? { ok: false, detail: "ollama is not running" } : { ok: true, detail: "fine" }),
  }));

  deepEqual(results.filter((r) => !r.ok).map((r) => r.name), ["linger", "git", "provider-ollama"]);
});

test("a passing rig reports every check ok", async () => {
  const results = await runDoctor(rig());

  deepEqual(results.map((r) => r.name), [
    "unit-active",
    "linger",
    "port-from-windows",
    "token",
    "node-22",
    "git",
    "claude-signed-in",
    "provider-codex",
    "provider-ollama",
    "plugin-copy-version",
    "agy-plugin-in-distro",
    "fetch-state",
    "clone-root-ext4",
    "tree-root-ext4",
    "mount-root",
    "automount-off",
    "overrides-resolve",
  ]);
  ok(results.every((r) => r.ok));
});

test("automountDisabled is true only for [automount] enabled=false", () => {
  equal(automountDisabled("[automount]\nenabled=false\n"), true);
  equal(automountDisabled("[automount]\r\nenabled = False # sandbox\r\n"), true);
  equal(automountDisabled("[automount]\nenabled=true\n"), false);
  equal(automountDisabled("[boot]\nenabled=false\n"), false);
  equal(automountDisabled("[automount]\n# enabled=false\n"), false);
  equal(automountDisabled(""), false);
});

test("automount-off reads /etc/wsl.conf in the distro and reports either state as ok", async () => {
  const cfg = { ...loadConfig(), wsl: { distro: "my-distro" } };
  const wslConf = (text) => {
    const scripts = [];
    const wsl = (_distro, script) => {
      scripts.push(script);
      return { status: 0, stdout: script.includes("/etc/wsl.conf") ? text : "", stderr: "" };
    };
    return { wsl, scripts };
  };

  const off = wslConf("[automount]\nenabled = false\n");
  const offVerdict = await defaultProbes(cfg, { wsl: off.wsl }).automountOff();
  equal(offVerdict.ok, true);
  ok(offVerdict.detail.startsWith("automount is off"), offVerdict.detail);
  ok(off.scripts.some((s) => s.includes("/etc/wsl.conf")), off.scripts.join("\n"));

  const on = wslConf("[boot]\nsystemd=true\n");
  const onVerdict = await defaultProbes(cfg, { wsl: on.wsl }).automountOff();
  equal(onVerdict.ok, true);
  ok(onVerdict.detail.startsWith("automount is on"), onVerdict.detail);
});

test("mount-root checks that the distro mounts /mnt/c", async () => {
  const cfg = { ...loadConfig(), wsl: { distro: "my-distro" } };
  const scripts = [];
  const wsl = (_distro, script) => {
    scripts.push(script);
    return { status: 0, stdout: "yes\n", stderr: "" };
  };

  const mounted = await defaultProbes(cfg, { wsl }).mountRoot();

  ok(mounted.ok);
  deepEqual(scripts, ["test -d /mnt/c && echo yes"]);
});

const UNIT_TEXT = 'Environment="PATH=/home/ubuntu/.local/bin:/usr/bin"\n';

function distroWith(scripts, { claudeRuns = true } = {}) {
  return (_distro, script) => {
    scripts.push(script);
    if (script.includes("swarm-service.service")) return { status: 0, stdout: UNIT_TEXT, stderr: "" };
    if (script.includes("claude --version")) return { status: claudeRuns ? 0 : 127, stdout: "2.1.142\n", stderr: "" };
    if (script.includes("SWARM_PROVIDER")) return { status: 0, stdout: "[]\n", stderr: "" };
    return { status: 0, stdout: JSON.stringify({ oauthAccount: { emailAddress: "dev@example.test" } }), stderr: "" };
  };
}

test("claude-signed-in's detail names the account", async () => {
  const cfg = { ...loadConfig(), wsl: { distro: "my-distro" } };

  const signedIn = await defaultProbes(cfg, { wsl: distroWith([]) }).claudeSignedIn();

  ok(signedIn.ok);
  ok(signedIn.detail.includes("dev@example.test"), signedIn.detail);
});

test("the claude probe runs on the unit's PATH, not a login shell's", async () => {
  const cfg = { ...loadConfig(), wsl: { distro: "my-distro" } };
  const scripts = [];

  const signedIn = await defaultProbes(cfg, { wsl: distroWith(scripts) }).claudeSignedIn();

  ok(signedIn.ok, signedIn.detail);
  ok(scripts.includes("env PATH='/home/ubuntu/.local/bin:/usr/bin' claude --version"), scripts.join("\n"));

  const missing = await defaultProbes(cfg, { wsl: distroWith([], { claudeRuns: false }) }).claudeSignedIn();
  equal(missing.ok, false);
});

test("the provider check runs on the unit's PATH", async () => {
  const cfg = { ...loadConfig(), wsl: { distro: "my-distro" } };
  const scripts = [];

  const provider = await defaultProbes(cfg, { wsl: distroWith(scripts) }).provider("ollama");

  ok(provider.ok, provider.detail);
  ok(scripts.some((script) => script.includes("| env PATH='/home/ubuntu/.local/bin:/usr/bin' SWARM_COPY=")), scripts.join("\n"));
});

test("a refused token names install as the remedy, since a restart reads the same token file", async () => {
  const cfg = { ...loadConfig(), wsl: { distro: "my-distro" } };
  const tokenPath = join(process.env.SWARM_HOME, "wsl-token");
  writeFileSync(tokenPath, "stale");
  try {
    const fetchImpl = async () => ({ status: 401, json: async () => ({}) });

    const result = await defaultProbes(cfg, { fetchImpl }).portFromWindows();

    equal(result.ok, false);
    ok(result.detail.endsWith("run swarm service install"), result.detail);
  } finally {
    rmSync(tokenPath, { force: true });
  }
});

test("an enabled Cursor is among the providers doctor checks", () => {
  const base = loadConfig();
  const cfg = { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, cursor: { ...base.providers?.cursor, enabled: true } } };
  ok(defaultProbes(cfg, { wsl: distroWith([]) }).providers.includes("cursor"));
});

const ANTIGRAVITY = (() => {
  const base = loadConfig();
  const on = { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, antigravity: { ...base.providers?.antigravity, enabled: true } } };
  const off = { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, antigravity: { ...base.providers?.antigravity, enabled: false } } };
  return { on, off };
})();

// The source copy under ~/.swarm/plugin/<identity> and the vendored tree under
// ~/.gemini/config/plugins/swarm, both in an isolated HOME the shell-backed distro reads.
function agyRig() {
  const home = mkdtempSync(join(tmpdir(), "swarm-doctor-agy-"));
  const version = pluginIdentity(PLUGIN_DIR);
  const vendored = join(home, ".gemini", "config", "plugins", "swarm");
  const copy = join(home, ".swarm", "plugin", version);
  mkdirSync(join(copy, "bin"), { recursive: true });
  mkdirSync(vendored, { recursive: true });
  const record = join(vendored, ".swarm-agy-version");
  const probe = () => defaultProbes(ANTIGRAVITY.on, { wsl: shellDistro(home) }).agyPluginInDistro();
  // A source copy is complete only with the marker and an executable launcher.
  const completeCopy = () => {
    writeFileSync(join(copy, ".swarm-copy-complete"), `${version}\n`);
    writeFileSync(join(copy, "bin", "swarm"), "#!/bin/sh\n", { mode: 0o755 });
  };
  return { home, version, vendored, copy, record, probe, completeCopy };
}

test("agy-plugin-in-distro distinguishes no record, pending, stale and complete", POSIX_ONLY, () => {
  const { record, probe, completeCopy, vendored, version } = agyRig();

  // No registration record: the vendored tree never saw this plugin.
  const missing = probe();
  equal(missing.ok, false);
  ok(missing.detail.includes("no swarm plugin in the distro's agy"), missing.detail);

  // The record exists but the source copy was pending when it was registered.
  writeFileSync(record, JSON.stringify({ identity: version, complete: false }));
  const pending = probe();
  equal(pending.ok, false);
  ok(pending.detail.includes("registered from a pending copy"), pending.detail);

  // The source copy is complete now but completion never flipped the record.
  completeCopy();
  const stalled = probe();
  equal(stalled.ok, false);
  ok(stalled.detail.includes("automatic completion did not run"), stalled.detail);

  // Complete, with the vendored launcher present.
  writeFileSync(record, JSON.stringify({ identity: version, complete: true }));
  mkdirSync(join(vendored, "bin"));
  writeFileSync(join(vendored, "bin", "swarm"), "#!/bin/sh\n", { mode: 0o755 });
  const current = probe();
  equal(current.ok, true, current.detail);
  ok(current.detail.includes(version), current.detail);

  // The record says complete but the vendored tree lost its launcher.
  rmSync(join(vendored, "bin", "swarm"));
  const unlaunched = probe();
  equal(unlaunched.ok, false);
  ok(unlaunched.detail.includes("bin/swarm"), unlaunched.detail);

  // An older identity is reported by name.
  writeFileSync(record, JSON.stringify({ identity: "0.0.1+old", complete: true }));
  const stale = probe();
  equal(stale.ok, false);
  ok(stale.detail.includes("0.0.1+old"), stale.detail);

  // Antigravity disabled: the probe passes without reading the distro.
  equal(defaultProbes(ANTIGRAVITY.off, { wsl: shellDistro(agyRig().home) }).agyPluginInDistro().ok, true);
});

test("plugin-copy-version needs the complete marker and an executable launcher", POSIX_ONLY, () => {
  const home = mkdtempSync(join(tmpdir(), "swarm-doctor-copy-"));
  const version = pluginIdentity(PLUGIN_DIR);
  const copy = join(home, ".swarm", "plugin", version);
  mkdirSync(join(copy, "bin"), { recursive: true });
  writeFileSync(join(copy, ".swarm-copy-complete"), `${version}\n`);
  writeFileSync(join(copy, "bin", "swarm"), "#!/bin/sh\n", { mode: 0o755 });
  const scripts = [];
  const shell = shellDistro(home);
  const probe = () => defaultProbes(ANTIGRAVITY.on, { wsl: (distro, script) => { scripts.push(script); return shell(distro, script); } }).pluginCopyVersion();

  equal(probe().ok, true);

  // Both markers: complete is tested first, so the copy is accepted.
  writeFileSync(join(copy, ".swarm-copy-pending"), JSON.stringify({ attempt: 0 }));
  equal(probe().ok, true, "a copy carrying both markers is complete");

  // A directory at the marker path is not the regular marker file completion requires.
  rmSync(join(copy, ".swarm-copy-complete"));
  mkdirSync(join(copy, ".swarm-copy-complete"));
  equal(probe().ok, false, "a directory at the marker path is not completion");
  rmSync(join(copy, ".swarm-copy-complete"), { recursive: true, force: true });
  writeFileSync(join(copy, ".swarm-copy-complete"), `${version}\n`);

  // A marker without an executable launcher is not complete, and the probe only reports it.
  rmSync(join(copy, "bin", "swarm"));
  const unlaunched = probe();
  equal(unlaunched.ok, false);
  ok(unlaunched.detail.includes("bin/swarm"), unlaunched.detail);

  // A pending copy with no complete marker is reported as pending.
  rmSync(join(copy, ".swarm-copy-complete"));
  const pending = probe();
  equal(pending.ok, false);
  ok(pending.detail.includes("pending"), pending.detail);

  // The probe is read-only: it never starts the fetcher or a copy of the engine.
  ok(!scripts.some((script) => /fetch-binary|ensurePluginCopy|scripts\/swarm\.mjs/.test(script)), scripts.join("\n"));
});

const fetchStateProbes = (wsl, pluginRoot) => defaultProbes({ ...loadConfig(), wsl: { distro: "my-distro" } }, { wsl, pluginRoot });

// A private plugin tree: the launcher checks read this root, so a fetched
// plugins/swarm/bin/swarm in the checkout cannot decide the branch under test.
function privatePluginRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-doctor-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(join(PLUGIN_DIR, "package.json"), join(dir, "package.json"));
  mkdirSync(join(dir, "bin"), { recursive: true });
  return dir;
}

test("fetchLogPair reads the recorded pair, quoted spaces included", () => {
  deepEqual(fetchLogPair("noise\nattempt state-root=/a/.swarm fetch-dir=/a/.swarm/fetch/k\n"),
    { stateRoot: "/a/.swarm", fetchDir: "/a/.swarm/fetch/k" });
  deepEqual(fetchLogPair(`attempt state_root "/mnt/c/First Last/.swarm" fetchDir '/mnt/c/First Last/.swarm/fetch/k'`),
    { stateRoot: "/mnt/c/First Last/.swarm", fetchDir: "/mnt/c/First Last/.swarm/fetch/k" });
  equal(fetchLogPair("attempt failed"), null);
});

// The fetchers write one compact JSON object per line, so a regex that needs
// whitespace before the key never sees it. This fixture feeds a line produced by
// the real POSIX producer, not a hand-written format.
test("fetchLogPair reads the JSON line the POSIX fetcher writes", POSIX_ONLY, () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-fetchlog-"));
  try {
    const root = join(dir, "state root");
    mkdirSync(root, { recursive: true });
    const lib = fileURLToPath(new URL("../bin/fetch-lib.sh", import.meta.url));
    const q = (value) => `'${value.replace(/'/g, `'\\''`)}'`;
    const r = spawnSync("sh", ["-c",
      `fetch_dir=${q(dir)}; state_root=${q(root)}; . ${q(lib)}; log_outcome published`],
    { encoding: "utf8" });
    equal(r.status, 0, r.stderr);
    const line = readFileSync(join(dir, "fetch.log"), "utf8").trim();
    ok(line.startsWith('{"attemptedAt":'), line);
    deepEqual(fetchLogPair(line), { stateRoot: root, fetchDir: dir });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetch-state reports the derived state root, fetch dir, log and fallback binary", POSIX_ONLY, (t) => {
  const pluginRoot = privatePluginRoot(t);
  const { stateRoot, key, fetchDir } = fetchStateDir(pluginRoot);
  mkdirSync(fetchDir, { recursive: true });
  writeFileSync(join(fetchDir, "fetch.log"), `${JSON.stringify({ attemptedAt: 1, stateRoot, fetchDir, outcome: "published" })}\n`);
  mkdirSync(join(stateRoot, "bin", key), { recursive: true });
  writeFileSync(join(stateRoot, "bin", key, "swarm"), "#!/bin/sh\n", { mode: 0o755 });

  const verdict = fetchStateProbes(shellDistro(process.env.HOME), pluginRoot).fetchState();
  equal(verdict.ok, true, verdict.detail);
  ok(verdict.detail.includes(stateRoot), verdict.detail);
  ok(verdict.detail.includes(fetchDir), verdict.detail);
  ok(verdict.detail.includes(join(fetchDir, "fetch.log")), verdict.detail);
  ok(verdict.detail.includes("state-root install"), verdict.detail);

  // An executable launcher in the plugin tree takes precedence over the fallback.
  writeFileSync(join(pluginRoot, "bin", "swarm"), "#!/bin/sh\n", { mode: 0o755 });
  const primary = fetchStateProbes(shellDistro(process.env.HOME), pluginRoot).fetchState();
  ok(primary.detail.startsWith(`binary ${join(pluginRoot, "bin", "swarm")}`), primary.detail);
  ok(!primary.detail.includes("state-root install"), primary.detail);
});

// The check reads four facts (log, pointer, launchers, manifest error); they share one
// distro call so a doctor run does not pay a process crossing per fact.
test("fetch-state answers in one distro call", POSIX_ONLY, (t) => {
  const pluginRoot = privatePluginRoot(t);
  const { stateRoot, key, fetchDir } = fetchStateDir(pluginRoot);
  mkdirSync(fetchDir, { recursive: true });
  writeFileSync(join(fetchDir, "fetch.log"), `${JSON.stringify({ attemptedAt: 1, stateRoot, fetchDir, outcome: "published" })}\n`);
  writeFileSync(join(fetchDir, "manifest-error.json"), JSON.stringify({ reason: "no bin/release.json" }));
  mkdirSync(join(stateRoot, "bin", key), { recursive: true });
  writeFileSync(join(stateRoot, "bin", key, "swarm"), "#!/bin/sh\n", { mode: 0o755 });

  const calls = [];
  const shell = shellDistro(process.env.HOME);
  const wsl = (distro, script) => { calls.push(script); return shell(distro, script); };
  const verdict = fetchStateProbes(wsl, pluginRoot).fetchState();
  equal(calls.length, 1, calls.join("\n---\n"));
  ok(calls[0].includes("fetch.log") && calls[0].includes("state-root") && calls[0].includes("manifest-error.json"), calls[0]);
  equal(verdict.ok, true, verdict.detail);
  ok(verdict.detail.includes("state-root install"), verdict.detail);
});

test("fetch-state follows the pair recorded in fetch.log and reports a divergence", POSIX_ONLY, (t) => {
  const pluginRoot = privatePluginRoot(t);
  const { stateRoot, key, fetchDir } = fetchStateDir(pluginRoot);
  rmSync(fetchDir, { recursive: true, force: true });
  const recordedRoot = mkdtempSync(join(tmpdir(), "swarm-doctor-recorded-"));
  const recordedFetch = join(recordedRoot, "fetch", key);
  mkdirSync(recordedFetch, { recursive: true });
  writeFileSync(join(recordedFetch, "fetch.log"), `${JSON.stringify({ attemptedAt: 1, stateRoot: recordedRoot, fetchDir: recordedFetch, outcome: "published" })}\n`);
  writeFileSync(join(recordedFetch, "manifest-error.json"), JSON.stringify({
    reason: "no bin/release.json", manifestPath: join(stateRoot, "bin", "release.json"), exists: false, size: 0, mtime: 0, digest: "", attemptedAt: 1,
  }));
  writeFileSync(join(stateRoot, "state-root"), `${recordedRoot}\n`);
  mkdirSync(join(recordedRoot, "bin", key), { recursive: true });
  writeFileSync(join(recordedRoot, "bin", key, "swarm"), "#!/bin/sh\n", { mode: 0o755 });

  const verdict = fetchStateProbes(shellDistro(process.env.HOME), pluginRoot).fetchState();
  equal(verdict.ok, true, verdict.detail);
  ok(verdict.detail.includes(recordedRoot), verdict.detail);
  ok(verdict.detail.includes(recordedFetch), verdict.detail);
  ok(verdict.detail.includes(fetchDir), "the derived fetch dir is reported too: " + verdict.detail);
  ok(verdict.detail.includes("no bin/release.json"), verdict.detail);
  rmSync(join(stateRoot, "state-root"), { force: true });
});

test("fetch-state compares a Windows-host record and a distro record in one namespace", POSIX_ONLY, (t) => {
  const pluginRoot = privatePluginRoot(t);
  const saved = process.env.SWARM_HOME;
  process.env.SWARM_HOME = "/mnt/c/Users/me/.swarm";
  try {
    const { key } = fetchStateDir(pluginRoot);
    const scripts = [];
    // The batched probe prints the log between its section markers; the pointer and the
    // manifest error are absent in this fixture.
    const cat = (log) => (_distro, script) => {
      scripts.push(script);
      return { status: 0, stdout: `\n@@log@@\n${log.trimEnd()}\n@@pointer@@\n\n@@error@@\n`, stderr: "" };
    };
    // The fetcher records the path it was given; a Windows-host fetch writes `C:\…`, a distro
    // fetch `/mnt/c/…`. Both name the same directory and must not be reported as a divergence.
    const windows = `${JSON.stringify({ attemptedAt: 1, stateRoot: "C:\\Users\\me\\.swarm", fetchDir: `C:\\Users\\me\\.swarm\\fetch\\${key}`, outcome: "published" })}\n`;
    const host = fetchStateProbes(cat(windows), pluginRoot).fetchState();
    ok(!host.detail.includes("not the derived"), host.detail);
    ok(host.detail.includes("/mnt/c/Users/me/.swarm"), host.detail);
    const distro = `${JSON.stringify({ attemptedAt: 1, stateRoot: "/mnt/c/Users/me/.swarm", fetchDir: `/mnt/c/Users/me/.swarm/fetch/${key}`, outcome: "published" })}\n`;
    const translated = fetchStateProbes(cat(distro), pluginRoot).fetchState();
    ok(!translated.detail.includes("not the derived"), translated.detail);

    // The recorded file is read through the distro channel, translated into distro spelling;
    // no raw Windows path is handed to the host filesystem.
    ok(scripts.some((script) => script.includes(`cat '/mnt/c/Users/me/.swarm/fetch/${key}/fetch.log'`)), scripts.join("\n"));
    ok(!scripts.some((script) => script.includes("C:\\Users")), scripts.join("\n"));
  } finally {
    process.env.SWARM_HOME = saved;
  }
});
