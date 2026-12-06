import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { automountDisabled, defaultProbes, runDoctor } from "../src/wsl/doctor.mjs";
import { loadConfig } from "../src/config.mjs";
import { pluginIdentity } from "../src/wsl/plugin-copy.mjs";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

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
    cloneRootExt4: pass,
    treeRootExt4: pass,
    mountRoot: pass,
    automountOff: pass,
    overridesResolve: pass,
    ...overrides,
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

test("agy-plugin-in-distro compares agy's vendored copy with this plugin's version", () => {
  const base = loadConfig();
  const on = { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, antigravity: { ...base.providers?.antigravity, enabled: true } } };
  const vendored = (marker) => (_distro, script) =>
    ({ status: 0, stdout: script.includes(".gemini/config/plugins/swarm") ? marker : "", stderr: "" });
  const current = pluginIdentity(PLUGIN_DIR);

  equal(defaultProbes(on, { wsl: vendored(`${current}\n`) }).agyPluginInDistro().ok, true);
  const missing = defaultProbes(on, { wsl: vendored("") }).agyPluginInDistro();
  equal(missing.ok, false);
  ok(missing.detail.includes("without leaf-guard"), missing.detail);
  const stale = defaultProbes(on, { wsl: vendored("0.0.1+old\n") }).agyPluginInDistro();
  equal(stale.ok, false);
  ok(stale.detail.includes("0.0.1+old"), stale.detail);
  const off = { ...base, wsl: { distro: "my-distro" }, providers: { ...base.providers, antigravity: { ...base.providers?.antigravity, enabled: false } } };
  equal(defaultProbes(off, { wsl: vendored("") }).agyPluginInDistro().ok, true);
});
