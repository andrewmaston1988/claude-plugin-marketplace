// `swarm plugins list|set`: which plugins a leaf starts. Every spawn and every home is a
// fake — nothing here reads or writes the real ~/.swarm or ~/.claude.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cmdPlugins } from "../scripts/cmd-plugins.mjs";

const SLACK_PLUGIN = "slack-bridge@andrewmaston1988-claude-plugins";
const SLACK_SERVER = "plugin:slack-bridge:slack-bridge-remote";
const PIPELINE = "pipeline@andrewmaston1988-claude-plugins";
const SUPERPOWERS = "superpowers@claude-plugins-official";
const SWARM = "swarm@andrewmaston1988-claude-plugins";
const DISCIPLINE = "discipline@andrewmaston1988-claude-plugins";

// One entry per install scope, so PIPELINE appears twice.
const PLUGINS = JSON.stringify([
  { id: SUPERPOWERS, enabled: true, scope: "user" },
  { id: PIPELINE, enabled: true, scope: "user" },
  { id: SLACK_PLUGIN, enabled: true, scope: "user" },
  { id: SWARM, enabled: true, scope: "user" },
  { id: DISCIPLINE, enabled: false, scope: "user" },
  { id: PIPELINE, enabled: true, scope: "local" },
]);
const MCP_LISTING = `${SLACK_SERVER}: node /opt/claude-slack.mjs - ✔ Connected\nscout: http://localhost:8765/mcp (HTTP) - ✔ Connected\n`;

// Answers `claude plugin list --json` and `claude mcp list` by what the argv names.
function fakeSpawn({ plugins = PLUGINS, mcp = MCP_LISTING, pluginStatus = 0 } = {}) {
  const calls = [];
  const fn = (cmd, args = [], opts = {}) => {
    calls.push({ cmd, args, opts });
    if (cmd === "where") return { status: 1, stdout: "", stderr: "" };
    if (args.includes("plugin")) return { status: pluginStatus, stdout: plugins, stderr: pluginStatus ? "boom" : "" };
    return { status: 0, stdout: mcp, stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "swarm-cmd-plugins-"));
  return {
    root,
    home: join(root, "home"),
    configPath: join(root, "config.json"),
    capture() {
      const lines = [];
      return { out: (line) => lines.push(String(line)), err: (line) => lines.push(String(line)), text: () => lines.join("\n") };
    },
    done() { rmSync(root, { recursive: true, force: true }); },
  };
}

const read = (box) => JSON.parse(readFileSync(box.configPath, "utf8"));
const optionsFor = (box, sink, spawn = fakeSpawn()) => ({
  cfg: {}, configPath: box.configPath, home: box.home, spawn, out: sink.out, err: sink.err,
});

test("swarm plugins list --json: each installed plugin once, off/on state and repo turn-ons; swarm is not offered", () => {
  const box = sandbox();
  try {
    const sink = box.capture();
    const cfg = { plugins: { off: [SUPERPOWERS, "gone@m"] }, projects: [{ name: "rts-mobile", plugins: { on: [SUPERPOWERS] } }] };
    equal(cmdPlugins(["list", "--json"], { ...optionsFor(box, sink), cfg }), 0, sink.text());
    const report = JSON.parse(sink.text());
    deepEqual(report.plugins.map((p) => p.id), [SUPERPOWERS, PIPELINE, SLACK_PLUGIN, DISCIPLINE, "gone@m"]);
    const byId = Object.fromEntries(report.plugins.map((p) => [p.id, p]));
    equal(byId[SUPERPOWERS].off, true);
    deepEqual(byId[SUPERPOWERS].onFor, ["rts-mobile"]);
    equal(byId[PIPELINE].off, false);
    equal(byId[DISCIPLINE].enabled, false);
    equal(byId["gone@m"].status, "not installed");
    deepEqual(report.repos.map((r) => [r.name, r.on]), [["rts-mobile", [SUPERPOWERS]]]);
  } finally {
    box.done();
  }
});

test("swarm plugins list: a failing listing exits 1 naming the command to run by hand", () => {
  const box = sandbox();
  try {
    const sink = box.capture();
    equal(cmdPlugins(["list"], optionsFor(box, sink, fakeSpawn({ pluginStatus: 1 }))), 1);
    ok(sink.text().includes("claude plugin list"), sink.text());
  } finally {
    box.done();
  }
});

test("swarm plugins set: writes plugins.off and the repo's on, minimal and idempotent; an empty --off clears them", () => {
  const box = sandbox();
  try {
    writeFileSync(box.configPath, JSON.stringify({ providers: { claude: { enabled: true } }, projects: [{ name: "rts-mobile", hooks: { preToolUse: "cmd" } }] }, null, 2) + "\n");
    const sink = box.capture();
    const options = optionsFor(box, sink, fakeSpawn({ mcp: "scout: http://x - ✔ Connected\n" }));
    const argv = ["set", "--off", `${SUPERPOWERS},${PIPELINE}`, "--repo", `rts-mobile=${PIPELINE}`];
    equal(cmdPlugins(argv, options), 0, sink.text());
    const once = readFileSync(box.configPath, "utf8");
    const written = JSON.parse(once);
    deepEqual(written.plugins, { off: [PIPELINE, SUPERPOWERS] });
    deepEqual(written.projects, [{ name: "rts-mobile", hooks: { preToolUse: "cmd" }, plugins: { on: [PIPELINE] } }]);
    deepEqual(Object.keys(written).sort(), ["plugins", "projects", "providers"]);
    ok(sink.text().includes("leaf plugins:"), sink.text());
    ok(sink.text().includes("rts-mobile"), sink.text());

    equal(cmdPlugins(argv, options), 0, sink.text());
    equal(readFileSync(box.configPath, "utf8"), once);

    equal(cmdPlugins(["set", "--off", ""], options), 0, sink.text());
    const cleared = read(box);
    equal(Object.hasOwn(cleared, "plugins"), false);
    deepEqual(cleared.projects, [{ name: "rts-mobile", hooks: { preToolUse: "cmd" } }]);
  } finally {
    box.done();
  }
});

test("swarm plugins set: needs --off, a malformed --repo and an unknown subcommand are refused; nothing is written", () => {
  const box = sandbox();
  try {
    const sink = box.capture();
    const options = optionsFor(box, sink);
    equal(cmdPlugins(["set"], options), 1);
    ok(sink.text().includes("--off"), sink.text());
    equal(cmdPlugins(["set", "--off", PIPELINE, "--repo", "no-equals"], options), 1);
    ok(sink.text().includes("--repo wants"), sink.text());
    equal(cmdPlugins(["frobnicate"], options), 1);
    equal(existsSync(box.configPath), false);
  } finally {
    box.done();
  }
});

test("swarm plugins set: refuses swarm@<marketplace>, naming why, and writes nothing", () => {
  const box = sandbox();
  try {
    const sink = box.capture();
    const options = optionsFor(box, sink);
    equal(cmdPlugins(["set", "--off", `${PIPELINE},${SWARM}`], options), 1);
    ok(sink.text().includes(SWARM) && sink.text().includes("SWARM_LEAF"), sink.text());
    equal(cmdPlugins(["set", "--off", "swarm@some-other-market"], options), 1);
    equal(cmdPlugins(["set", "--off", PIPELINE, "--repo", `rts-mobile=${SWARM}`], options), 1);
    equal(existsSync(box.configPath), false, "a refused set must not create the config");
  } finally {
    box.done();
  }
});

test("swarm plugins set: refuses a plugin off while its plugin:<name>:* server is on, naming both fixes, and writes nothing", () => {
  const box = sandbox();
  try {
    const original = JSON.stringify({ providers: { claude: { enabled: true } } }, null, 2) + "\n";
    writeFileSync(box.configPath, original);
    const sink = box.capture();
    const options = optionsFor(box, sink);
    equal(cmdPlugins(["set", "--off", SLACK_PLUGIN], options), 1, sink.text());
    ok(sink.text().includes(SLACK_PLUGIN) && sink.text().includes(SLACK_SERVER), sink.text());
    ok(/give the plugin back/.test(sink.text()) && /turn the server off/.test(sink.text()), sink.text());
    equal(readFileSync(box.configPath, "utf8"), original);

    // A repo that gets the plugin back is not in conflict.
    equal(cmdPlugins(["set", "--off", SLACK_PLUGIN, "--repo", `rts-mobile=${SLACK_PLUGIN}`], options), 1, "the default for every other repo still conflicts");

    // Server already off in config: the same answer goes through.
    writeFileSync(box.configPath, JSON.stringify({ mcp: { off: [SLACK_SERVER] } }));
    equal(cmdPlugins(["set", "--off", SLACK_PLUGIN], options), 0, sink.text());
    deepEqual(read(box).plugins, { off: [SLACK_PLUGIN] });
  } finally {
    box.done();
  }
});

test("swarm plugins set: a near-miss server name does not trip the overlap", () => {
  const box = sandbox();
  try {
    const sink = box.capture();
    const spawn = fakeSpawn({ mcp: "plugin:slack-bridge-extra:x: node y - ✔ Connected\n" });
    equal(cmdPlugins(["set", "--off", SLACK_PLUGIN], optionsFor(box, sink, spawn)), 0, sink.text());
  } finally {
    box.done();
  }
});

test("swarm plugins set: a failed `claude mcp list` is named on stderr and the set still goes ahead", () => {
  const box = sandbox();
  try {
    const sink = box.capture();
    const errors = [];
    const spawn = (cmd, args = []) => {
      if (cmd === "where") return { status: 1, stdout: "", stderr: "" };
      return { status: 1, stdout: "", stderr: "mcp-boom" };
    };
    const options = { ...optionsFor(box, sink, spawn), err: (line) => errors.push(String(line)) };
    equal(cmdPlugins(["set", "--off", PIPELINE], options), 0, errors.join("\n"));
    const warning = errors.filter((line) => line.includes("overlap check"));
    equal(warning.length, 1, errors.join("\n"));
    ok(warning[0].includes("config only") && warning[0].includes("mcp-boom"), warning[0]);
    deepEqual(read(box).plugins, { off: [PIPELINE] });

    // A good listing stays quiet.
    errors.length = 0;
    equal(cmdPlugins(["set", "--off", PIPELINE], { ...options, spawn: fakeSpawn() }), 0);
    equal(errors.filter((line) => line.includes("overlap check")).length, 0);
  } finally {
    box.done();
  }
});
