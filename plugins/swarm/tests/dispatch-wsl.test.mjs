import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, match, ok } from "node:assert/strict";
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

const MAP = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: "/home/u/code/repo" }] });

const task = (over = {}) => ({
  id: "t", provider: "claude", model: "claude-haiku-4-5-20251001", effort: "medium", allowedTools: "Read,Grep,Glob", ...over,
});

const STREAM_FLAGS = ["--output-format", "stream-json", "--verbose"];

function withEnv(vars, fn) {
  const saved = { SWARM_PATH_MAP: process.env.SWARM_PATH_MAP, SWARM_LEAF_PLUGIN_DIR: process.env.SWARM_LEAF_PLUGIN_DIR };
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
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: undefined, SWARM_PATH_MAP: undefined }, () =>
    buildDispatch(task(), "p", CFG, { env: { SWARM_LEAF_PLUGIN_DIR: "/home/u/.swarm/plugin/v1" } }));
  ok(argv.join(" ").includes("--plugin-dir /home/u/.swarm/plugin/v1"));
});

test("claude leaves get --plugin-dir from the process env when the caller passes no env", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: "/home/u/.swarm/plugin/v1", SWARM_PATH_MAP: undefined }, () =>
    buildDispatch(task(), "p", CFG));
  ok(argv.join(" ").includes("--plugin-dir /home/u/.swarm/plugin/v1"));
});

test("a stray SWARM_LEAF_PLUGIN_DIR in the process env is ignored when the caller passes its env", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: "/stray/plugin", SWARM_PATH_MAP: undefined }, () =>
    buildDispatch(task(), "p", CFG, { env: {} }));
  ok(!argv.includes("--plugin-dir"));
});

test("with no WSL env the argv is byte-identical", () => {
  const { argv, env } = withEnv({ SWARM_LEAF_PLUGIN_DIR: undefined, SWARM_PATH_MAP: undefined }, () =>
    buildDispatch(task(), "p", CFG));
  deepEqual(argv, ["claude", "-p", "p", "--model", "claude-haiku-4-5-20251001", "--effort", "medium", "--allowedTools", "Read,Grep,Glob", "--settings", '{"outputStyle":"default"}', "--exclude-dynamic-system-prompt-sections", ...STREAM_FLAGS]);
  deepEqual(env, {});
});

test("the prompt starts with the path preamble under a map", () => {
  const { argv } = withEnv({ SWARM_PATH_MAP: MAP, SWARM_LEAF_PLUGIN_DIR: undefined }, () =>
    buildDispatch(task(), "p", CFG));
  const prompt = argv[argv.indexOf("-p") + 1];
  match(prompt, /^This leaf runs on Linux\. A Windows path under C:\/code\/repo in this prompt means the same relative path inside your current repository checkout\.\n\n/);
  ok(prompt.endsWith("\n\np"));
});

test("a codex leaf gets the path preamble ahead of its prompt under a map", () => {
  const { argv } = withEnv({ SWARM_PATH_MAP: MAP }, () => buildCodexInvocation({ model: "gpt-5-codex" }, "p", {}));
  match(argv.at(-1), /^This leaf runs on Linux\. A Windows path under C:\/code\/repo in this prompt means the same relative path inside your current repository checkout\.\n\np$/);
});

test("with no SWARM_PATH_MAP the codex argv is unchanged", () => {
  const { argv } = withEnv({ SWARM_PATH_MAP: undefined }, () => buildCodexInvocation({ model: "gpt-5-codex" }, "p", {}));
  deepEqual(argv, ["codex", "exec", "--json", "--model", "gpt-5-codex", "-c", 'model_reasoning_effort="medium"', "--sandbox", "read-only", "--skip-git-repo-check", "p"]);
});

test("a resumed claude leaf is not sent the path preamble again", () => {
  const { argv } = withEnv({ SWARM_PATH_MAP: MAP, SWARM_LEAF_PLUGIN_DIR: undefined }, () =>
    buildDispatch(task({ resume: "sess-1" }), "p", CFG));
  deepEqual(argv[argv.indexOf("-p") + 1], "p");
  ok(argv.includes("--resume"));
});

test("a resumed codex leaf is not sent the path preamble again", () => {
  const { argv } = withEnv({ SWARM_PATH_MAP: MAP }, () => buildCodexInvocation({ model: "gpt-5-codex", resume: "sess-1" }, "p", {}));
  deepEqual(argv.slice(-3), ["resume", "sess-1", "p"]);
});

const agyPrompt = (over) => {
  const adapter = createAntigravityProviderAdapter({ executable: "/bin/agy" });
  const { argv } = adapter.runner.buildInvocation({ model: "gemini-4-neon-low", ...over }, "p", { config: {} });
  return argv[argv.indexOf("-p") + 1];
};

test("an antigravity leaf gets the path preamble ahead of its prompt under a map", () => {
  match(withEnv({ SWARM_PATH_MAP: MAP }, () => agyPrompt({})),
    /^This leaf runs on Linux\. A Windows path under C:\/code\/repo in this prompt means the same relative path inside your current repository checkout\.\n\np$/);
});

test("with no SWARM_PATH_MAP, or on a resume, the antigravity prompt is unchanged", () => {
  deepEqual(withEnv({ SWARM_PATH_MAP: undefined }, () => agyPrompt({})), "p");
  deepEqual(withEnv({ SWARM_PATH_MAP: MAP }, () => agyPrompt({ resume: "sess-1" })), "p");
});

test("an ollama leaf gets --plugin-dir from the env the caller passes", () => {
  const { argv } = withEnv({ SWARM_LEAF_PLUGIN_DIR: undefined, SWARM_PATH_MAP: undefined }, () =>
    buildDispatch(task({ provider: "ollama", model: "glm-5.2:cloud" }), "p", CFG, { env: { SWARM_LEAF_PLUGIN_DIR: "/home/u/.swarm/plugin/v1" } }));
  ok(argv.join(" ").includes("--plugin-dir /home/u/.swarm/plugin/v1"), argv.join(" "));
});
