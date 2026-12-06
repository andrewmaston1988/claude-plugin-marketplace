import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, ok } from "node:assert/strict";
import { buildDispatch } from "../src/dispatch.mjs";
import { buildCodexInvocation } from "../src/codex.mjs";
import { createAntigravityProviderAdapter } from "../src/antigravity.mjs";

const CFG = {
  provider: {
    mode: "env",
    url: "http://localhost:11434",
    authToken: "ollama",
    launchCmd: "ollama launch claude --model {model} -- {args}",
  },
};

const task = (over = {}) => ({
  id: "t", provider: "claude", model: "claude-haiku-4-5-20251001", effort: "medium", allowedTools: "Read,Grep,Glob", ...over,
});

const STREAM_FLAGS = ["--output-format", "stream-json", "--verbose"];

function withEnv(vars, fn) {
  const saved = { SWARM_LEAF_PLUGIN_DIR: process.env.SWARM_LEAF_PLUGIN_DIR };
  try {
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("claude leaves get --plugin-dir from the env the caller passes", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: undefined }, () =>
    buildDispatch(task(), "p", CFG, { env: { SWARM_LEAF_PLUGIN_DIR: "/home/u/.swarm/plugin/v1" } }));
  ok(argv.join(" ").includes("--plugin-dir /home/u/.swarm/plugin/v1"));
});

test("claude leaves get --plugin-dir from the process env when the caller passes no env", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: "/home/u/.swarm/plugin/v1" }, () =>
    buildDispatch(task(), "p", CFG));
  ok(argv.join(" ").includes("--plugin-dir /home/u/.swarm/plugin/v1"));
});

test("a stray SWARM_LEAF_PLUGIN_DIR in the process env is ignored when the caller passes its env", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: "/stray/plugin" }, () =>
    buildDispatch(task(), "p", CFG, { env: {} }));
  ok(!argv.includes("--plugin-dir"));
});

test("with no WSL env the argv is byte-identical", () => {
  const { argv, env } = withEnv({ SWARM_LEAF_PLUGIN_DIR: undefined }, () =>
    buildDispatch(task(), "p", CFG));
  deepEqual(argv, ["claude", "-p", "p", "--model", "claude-haiku-4-5-20251001", "--effort", "medium", "--allowedTools", "Read,Grep,Glob", "--settings", '{"outputStyle":"default"}', "--exclude-dynamic-system-prompt-sections", ...STREAM_FLAGS]);
  deepEqual(env, {});
});

test("the codex argv ends with the prompt as given", () => {
  const { argv } = buildCodexInvocation({ model: "gpt-5-codex" }, "p", {});
  deepEqual(argv, ["codex", "exec", "--json", "--model", "gpt-5-codex", "-c", 'model_reasoning_effort="medium"', "--sandbox", "read-only", "--skip-git-repo-check", "p"]);
});

test("a resumed codex leaf ends with its session and the prompt as given", () => {
  const { argv } = buildCodexInvocation({ model: "gpt-5-codex", resume: "sess-1" }, "p", {});
  deepEqual(argv.slice(-3), ["resume", "sess-1", "p"]);
});

const agyPrompt = (over) => {
  const adapter = createAntigravityProviderAdapter({ executable: "/bin/agy" });
  const { argv } = adapter.runner.buildInvocation({ model: "gemini-4-neon-low", ...over }, "p", { config: {} });
  return argv[argv.indexOf("-p") + 1];
};

test("the antigravity prompt is passed as given, fresh or resumed", () => {
  deepEqual(agyPrompt({}), "p");
  deepEqual(agyPrompt({ resume: "sess-1" }), "p");
});

test("an ollama leaf gets --plugin-dir from the env the caller passes", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: undefined }, () =>
    buildDispatch(task({ provider: "ollama", model: "glm-5.2:cloud" }), "p", CFG, { env: { SWARM_LEAF_PLUGIN_DIR: "/home/u/.swarm/plugin/v1" } }));
  ok(argv.join(" ").includes("--plugin-dir /home/u/.swarm/plugin/v1"), argv.join(" "));
});
