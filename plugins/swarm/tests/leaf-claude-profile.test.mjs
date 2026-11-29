// What a Claude CLI leaf loads: every leaf gets the default output style, the dynamic
// prompt sections moved out of the cached prefix and the configured plugin off list;
// a verifier also gets a narrowed built-in tool set and no slash commands.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { tmpdir } from "node:os";
import { buildDispatch } from "../src/dispatch.mjs";

const CFG = {
  provider: { mode: "env", url: "http://localhost:11434", authToken: "ollama", launchCmd: "ollama launch claude --model {model} -- {args}" },
  providers: {
    claude: { enabled: true, allowedRoots: [tmpdir()] },
    ollama: { enabled: true, allowedRoots: [tmpdir()] },
  },
  disable1mContext: true,
};

const task = (over = {}) => ({
  id: "t", provider: "claude", model: "claude-haiku-4-5-20251001", effort: "medium", allowedTools: "Read,Grep,Glob",
  cwd: tmpdir(), originalCwd: tmpdir(), ...over,
});

const valueAfter = (argv, flag) => {
  const i = argv.indexOf(flag);
  return i < 0 ? undefined : argv[i + 1];
};
const settingsOf = (d) => {
  const raw = valueAfter(d.argv, "--settings");
  return raw === undefined ? null : JSON.parse(raw);
};
const toolsOf = (d) => valueAfter(d.argv, "--tools");

test("every Claude and Ollama leaf: outputStyle default and the dynamic sections excluded", () => {
  const launchCfg = { ...CFG, provider: { ...CFG.provider, mode: "launch" } };
  for (const [label, d] of [
    ["claude", buildDispatch(task(), "p", CFG)],
    ["ollama env", buildDispatch(task({ provider: "ollama", model: "glm-4.6:cloud" }), "p", CFG)],
    ["ollama launch", buildDispatch(task({ provider: "ollama", model: "glm-4.6:cloud" }), "p", launchCfg)],
    ["writer", buildDispatch(task({ allowedTools: "Read,Edit,Bash" }), "p", CFG)],
  ]) {
    equal(settingsOf(d)?.outputStyle, "default", label);
    ok(d.argv.includes("--exclude-dynamic-system-prompt-sections"), label);
  }
});

test("a task's own settings cannot displace outputStyle or the engine's enabledPlugins", () => {
  const d = buildDispatch(task({
    pluginsOff: ["a@m"],
    settings: { outputStyle: "andrew", enabledPlugins: { "a@m": true, "b@m": false }, env: { FOO: "1" } },
  }), "p", CFG);
  deepEqual(settingsOf(d), { env: { FOO: "1" }, outputStyle: "default", enabledPlugins: { "a@m": false, "b@m": false } });
});

test("pluginsOff becomes enabledPlugins false; none leaves the key out", () => {
  deepEqual(settingsOf(buildDispatch(task({ pluginsOff: ["a@m", "b@n"] }), "p", CFG)).enabledPlugins, { "a@m": false, "b@n": false });
  ok(!("enabledPlugins" in settingsOf(buildDispatch(task(), "p", CFG))));
  ok(!("enabledPlugins" in settingsOf(buildDispatch(task({ pluginsOff: [] }), "p", CFG))));
});

test("plugins and mcp settings ride together with the 1M env", () => {
  const d = buildDispatch(task({ pluginsOff: ["a@m"], mcpOff: ["blender"], contextWindow: "1m" }), "p", { ...CFG, disable1mContext: false });
  deepEqual(settingsOf(d), {
    env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "0" },
    deniedMcpServers: [{ serverName: "blender" }],
    outputStyle: "default",
    enabledPlugins: { "a@m": false },
  });
});

test("a verifier: --tools is its allowedTools plus ToolSearch, and slash commands are off", () => {
  const d = buildDispatch(task({ role: "verifier" }), "p", CFG);
  equal(toolsOf(d), "Read,Grep,Glob,ToolSearch");
  ok(d.argv.includes("--disable-slash-commands"));
  equal(valueAfter(d.argv, "--allowedTools"), "Read,Grep,Glob");
});

test("a verifier with returns also lists StructuredOutput; a permission pattern lists its bare tool name", () => {
  const d = buildDispatch(task({ role: "verifier", allowedTools: "Read,Bash(git log:*),mcp__scout", returns: { type: "object" } }), "p", CFG);
  deepEqual(toolsOf(d).split(","), ["Read", "Bash", "mcp__scout", "StructuredOutput", "ToolSearch"]);
  equal(valueAfter(d.argv, "--allowedTools"), "Read,Bash(git log:*),mcp__scout,StructuredOutput");
});

test("a verifier that names Skill keeps slash commands, and Skill rides in --tools", () => {
  const d = buildDispatch(task({ role: "verifier", allowedTools: "Read,Skill" }), "p", CFG);
  ok(!d.argv.includes("--disable-slash-commands"));
  ok(toolsOf(d).split(",").includes("Skill"));
});

test("an Ollama verifier gets the same profile", () => {
  const d = buildDispatch(task({ role: "verifier", provider: "ollama", model: "glm-4.6:cloud" }), "p", CFG);
  equal(toolsOf(d), "Read,Grep,Glob,ToolSearch");
  ok(d.argv.includes("--disable-slash-commands"));
});

test("a writer, and a task with another role or none, passes no --tools and no --disable-slash-commands", () => {
  for (const over of [{ allowedTools: "Read,Edit,Bash" }, {}, { role: "reviewer" }]) {
    const d = buildDispatch(task(over), "p", CFG);
    equal(toolsOf(d), undefined, JSON.stringify(over));
    ok(!d.argv.includes("--disable-slash-commands"), JSON.stringify(over));
  }
});
