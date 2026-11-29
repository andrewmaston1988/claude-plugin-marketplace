// Leaf plugins: the machine-wide `plugins.off` set, the per-repo `projects[].plugins.on`
// override, the per-leaf `--settings.enabledPlugins`, the plugin/server overlap refusal
// and the digest/ask paths that carry them. Mirrors leaf-mcp.test.mjs.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cleanPluginsConfig, leafPluginsOff, parsePluginList, pluginServerOverlaps } from "../src/leaf-plugins.mjs";
import { loadConfig } from "../src/config.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { buildDigestTask } from "../src/digest.mjs";
import { askLeaf } from "../src/ask.mjs";
import { initResultsDir, writeManifestSnapshot, writeResult } from "../src/results.mjs";
import { fakeSpawnFactory, makeIo, STREAM } from "./helpers/fake-io.mjs";
import { CFG, claudeTask, errorsOf, tmp, writeManifest } from "./helpers/manifest-fixtures.mjs";

const SLACK_PLUGIN = "slack-bridge@andrewmaston1988-claude-plugins";
const SLACK_SERVER = "plugin:slack-bridge:slack-bridge-remote";
const PIPELINE = "pipeline@andrewmaston1988-claude-plugins";
const SUPERPOWERS = "superpowers@claude-plugins-official";

function tmpConfig(body) {
  const dir = mkdtempSync(join(tmpdir(), "swarm-plugins-cfg-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(body));
  return { dir, path };
}

function loadWith(body) {
  const { dir, path } = tmpConfig(body);
  try {
    return loadConfig(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function messageFor(body) {
  try {
    loadWith(body);
  } catch (e) {
    return e.message;
  }
  throw new Error("expected loadConfig to throw");
}

// ── config surface ───────────────────────────────────────────────────────────

test("plugins: absent loads; wrong type, empty string and an unknown key are refused with the inline example", () => {
  ok(loadWith({}).providers);
  const bad = (body, needle) => {
    const message = messageFor(body);
    ok(message.includes(needle), message);
    ok(message.includes('"plugins": {"off": ["'), message);
  };
  bad({ plugins: "x" }, "plugins in");
  bad({ plugins: { off: "x" } }, "plugins.off");
  bad({ plugins: { off: [""] } }, "plugins.off");
  bad({ plugins: { deny: [] } }, "deny");
  deepEqual(loadWith({ plugins: { off: [SUPERPOWERS] } }).plugins, { off: [SUPERPOWERS] });
});

test("projects: an entry with only plugins.on loads; a bad plugins.on is refused; neither still names plugins", () => {
  deepEqual(loadWith({ projects: [{ name: "rts-mobile", plugins: { on: [SUPERPOWERS] } }] }).projects,
    [{ name: "rts-mobile", plugins: { on: [SUPERPOWERS] } }]);
  const bad = messageFor({ projects: [{ name: "rts-mobile", plugins: { on: "x" } }] });
  ok(bad.includes("projects[0].plugins.on"), bad);
  ok(bad.includes('"plugins": {"on": ["'), bad);
  ok(messageFor({ projects: [{ name: "rts-mobile", plugins: { on: [""] } }] }).includes("projects[0].plugins.on"));
  ok(messageFor({ projects: [{ name: "rts-mobile", plugins: "x" }] }).includes("projects[0].plugins"));
  ok(messageFor({ projects: [{ name: "rts-mobile", plugins: { off: [] } }] }).includes("unknown key 'off'"));
  const neither = messageFor({ projects: [{ name: "nothing" }] });
  ok(neither.includes("sets neither hooks, mcp nor plugins"), neither);
});

// ── pure helpers ─────────────────────────────────────────────────────────────

test("leafPluginsOff: repo on subtracts; sorted and de-duplicated; nothing configured is empty", () => {
  const cfg = { plugins: { off: [SUPERPOWERS, PIPELINE, PIPELINE] } };
  deepEqual(leafPluginsOff({ cfg }), [PIPELINE, SUPERPOWERS]);
  deepEqual(leafPluginsOff({ cfg, project: { name: "r", plugins: { on: [PIPELINE] } } }), [SUPERPOWERS]);
  deepEqual(leafPluginsOff({ cfg: {} }), []);
  deepEqual(leafPluginsOff({ cfg: { plugins: { off: [] } } }), []);
});

test("parsePluginList: ids and enabled state, a duplicated id once, garbage as an empty list", () => {
  const text = JSON.stringify([
    { id: PIPELINE, enabled: true, scope: "user" },
    { id: "rust-analyzer-lsp@claude-plugins-official", enabled: true, scope: "local" },
    { id: "rust-analyzer-lsp@claude-plugins-official", enabled: true, scope: "user" },
    { id: "discipline@x", enabled: false },
    { nope: 1 },
  ]);
  deepEqual(parsePluginList(text), [
    { id: PIPELINE, enabled: true },
    { id: "rust-analyzer-lsp@claude-plugins-official", enabled: true },
    { id: "discipline@x", enabled: false },
  ]);
  deepEqual(parsePluginList("not json"), []);
  deepEqual(parsePluginList("{}"), []);
});

test("cleanPluginsConfig: on names not off are dropped; mcp and hooks on the same entry survive; emptied keys go", () => {
  const raw = {
    projects: [
      { name: "rts-mobile", plugins: { on: [PIPELINE, SUPERPOWERS] }, mcp: { on: ["blender"] } },
      { name: "primordial", hooks: { preToolUse: "node guard.mjs" }, plugins: { on: [PIPELINE] } },
      { name: "gone-repo", plugins: { on: [PIPELINE] } },
    ],
    plugins: { off: [PIPELINE] },
    mcp: { off: ["blender"] },
  };
  const next = cleanPluginsConfig(raw, { off: [PIPELINE], repos: [{ name: "rts-mobile", on: [PIPELINE] }] });
  deepEqual(next.projects, [
    { name: "rts-mobile", plugins: { on: [PIPELINE] }, mcp: { on: ["blender"] } },
    { name: "primordial", hooks: { preToolUse: "node guard.mjs" } },
  ]);
  deepEqual(next.plugins, { off: [PIPELINE] });
  deepEqual(next.mcp, { off: ["blender"] });
  deepEqual(raw.projects[1].plugins, { on: [PIPELINE] });

  const cleared = cleanPluginsConfig({ plugins: { off: [PIPELINE] }, projects: [{ name: "rts-mobile", plugins: { on: [PIPELINE] } }] }, { off: [], repos: [] });
  equal(Object.hasOwn(cleared, "plugins"), false);
  deepEqual(cleared.projects, []);
});

test("pluginServerOverlaps: a plugin off with its own server on is named; a near-miss server and an off server are not", () => {
  const base = { plugins: { off: [SLACK_PLUGIN] } };
  deepEqual(pluginServerOverlaps({ cfg: base, roster: [SLACK_SERVER] }), [{ repo: null, plugin: SLACK_PLUGIN, server: SLACK_SERVER }]);
  deepEqual(pluginServerOverlaps({ cfg: base, roster: ["plugin:slack-bridge-extra:x", "plugin:slack:y", "slack-bridge", "context7"] }), []);
  deepEqual(pluginServerOverlaps({ cfg: { ...base, mcp: { off: [SLACK_SERVER] } }, roster: [SLACK_SERVER] }), []);
  // Per repo: the repo that keeps the plugin is fine, every other repo is not.
  deepEqual(pluginServerOverlaps({
    cfg: { ...base, projects: [{ name: "slacky", plugins: { on: [SLACK_PLUGIN] } }] }, roster: [SLACK_SERVER],
  }), [{ repo: null, plugin: SLACK_PLUGIN, server: SLACK_SERVER }]);
  // The server turned on only for one repo conflicts there alone, found from config without a roster.
  deepEqual(pluginServerOverlaps({
    cfg: { ...base, mcp: { off: [SLACK_SERVER] }, projects: [{ name: "r", mcp: { on: [SLACK_SERVER] } }] },
  }), [{ repo: "r", plugin: SLACK_PLUGIN, server: SLACK_SERVER }]);
  deepEqual(pluginServerOverlaps({ cfg: {}, roster: [SLACK_SERVER] }), []);
});

// ── normalization: the off set per leaf ─────────────────────────────────────

function planFor(dir, body, { repo = "plain-repo", cfg = CFG, lines = [] } = {}) {
  return loadManifest(writeManifest(dir, body), cfg, dir, {
    io: { repoToplevel: () => join(dir, repo), mcpTools: () => [], stdout: (line) => lines.push(line) },
  });
}

test("a leaf gets pluginsOff minus its repo's on set; an unmatched repo keeps the full list", () => {
  const dir = tmp();
  try {
    const cfg = { ...CFG, plugins: { off: [SUPERPOWERS, PIPELINE] }, projects: [{ name: "rts-mobile", plugins: { on: [PIPELINE] } }] };
    const body = { tasks: [claudeTask()] };
    deepEqual(planFor(dir, body, { repo: "rts-mobile", cfg }).tasks[0].pluginsOff, [SUPERPOWERS]);
    deepEqual(planFor(dir, body, { repo: "other-repo", cfg }).tasks[0].pluginsOff, [PIPELINE, SUPERPOWERS]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no plugins config, or an empty off list, leaves no pluginsOff key and prints no plugins line", () => {
  const dir = tmp();
  try {
    const lines = [];
    const body = { tasks: [claudeTask()] };
    ok(!("pluginsOff" in planFor(dir, body, { cfg: CFG, lines }).tasks[0]));
    ok(!("pluginsOff" in planFor(dir, body, { cfg: { ...CFG, plugins: { off: [] } }, lines }).tasks[0]));
    ok(!lines.some((l) => l.startsWith("leaf plugins:")), lines.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate prints 'leaf plugins: off <ids>' right after 'leaf mcp:', with the repo's turn-on noted", () => {
  const dir = tmp();
  try {
    const lines = [];
    const cfg = { ...CFG, mcp: { off: ["blender"] }, plugins: { off: [SUPERPOWERS, PIPELINE] }, projects: [{ name: "rts-mobile", plugins: { on: [PIPELINE] } }] };
    planFor(dir, { tasks: [claudeTask()] }, { cfg, repo: "other-repo", lines });
    const at = lines.findIndex((l) => l.startsWith("leaf mcp:"));
    ok(at >= 0, lines.join("\n"));
    equal(lines[at + 1], `leaf plugins: off ${PIPELINE}, ${SUPERPOWERS}`);

    const turnedOn = [];
    planFor(dir, { tasks: [claudeTask()] }, { cfg, repo: "rts-mobile", lines: turnedOn });
    ok(turnedOn.includes(`leaf plugins: off ${SUPERPOWERS} (rts-mobile turns on ${PIPELINE})`), turnedOn.join("\n"));

    const none = [];
    planFor(dir, { tasks: [claudeTask()] }, {
      cfg: { ...CFG, plugins: { off: [PIPELINE] }, projects: [{ name: "rts-mobile", plugins: { on: [PIPELINE] } }] }, repo: "rts-mobile", lines: none,
    });
    ok(none.includes(`leaf plugins: off none (rts-mobile turns on ${PIPELINE})`), none.join("\n"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validate refuses a plugin off while its server is on, naming both fixes", () => {
  const dir = tmp();
  try {
    const cfg = { ...CFG, plugins: { off: [SLACK_PLUGIN] }, mcp: { off: ["blender", SLACK_SERVER] }, projects: [{ name: "plain-repo", mcp: { on: [SLACK_SERVER] } }] };
    const message = errorsOf(() => planFor(dir, { tasks: [claudeTask()] }, { cfg })).join("|");
    ok(message.includes(SLACK_PLUGIN) && message.includes(SLACK_SERVER), message);
    ok(message.includes("plain-repo"), message);
    ok(message.includes("plugins") && message.includes("mcp"), message);
    ok(/give .* back|turn the server off/i.test(message), message);
    // The same plugin off with the server off everywhere validates.
    const fine = { ...CFG, plugins: { off: [SLACK_PLUGIN] }, mcp: { off: [SLACK_SERVER] } };
    deepEqual(planFor(dir, { tasks: [claudeTask()] }, { cfg: fine }).tasks[0].pluginsOff, [SLACK_PLUGIN]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── digest and ask ──────────────────────────────────────────────────────────

test("the digest carries the dispatching repo's plugin set, at validate and at run time", () => {
  const dir = tmp();
  try {
    const cfg = { ...CFG, plugins: { off: [SUPERPOWERS, PIPELINE] }, projects: [{ name: "rts-mobile", plugins: { on: [PIPELINE] } }] };
    const plan = planFor(dir, {
      tasks: [claudeTask()],
      digest: { provider: "claude", model: "claude-haiku-4-5-20251001" },
    }, { cfg, repo: "rts-mobile" });
    deepEqual(plan.pluginsOff, [SUPERPOWERS]);
    deepEqual(buildDigestTask(plan).pluginsOff, [SUPERPOWERS]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("swarm ask rebuilds pluginsOff from the current config through _projectFor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-plugins-ask-"));
  try {
    initResultsDir(dir);
    writeResult(dir, "leaf", {
      id: "leaf", provider: "claude", model: "claude-haiku-4-5-20251001", ok: true, exit: 0, durationMs: 5,
      output: "x", sessionId: "s-1", cwd: tmpdir(), originalCwd: tmpdir(), allowedTools: "Read,Grep",
    });
    writeManifestSnapshot(dir, { cwd: tmpdir(), resultsDir: dir, tasks: [{ id: "leaf", provider: "claude", model: "claude-haiku-4-5-20251001" }] });
    const spawn = fakeSpawnFactory(() => ({ output: STREAM }));
    const cfg = { ...CFG, plugins: { off: [SUPERPOWERS, PIPELINE] } };
    await askLeaf({
      resultsDir: dir, taskId: "leaf", question: "q", cfg, io: makeIo(spawn),
      _projectFor: () => ({ project: { name: "rts-mobile", plugins: { on: [PIPELINE] } }, repoName: "rts-mobile" }),
    });
    const args = spawn.calls[0].args;
    deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]).enabledPlugins, { [SUPERPOWERS]: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
