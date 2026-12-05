import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, throws } from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { ValidationError } from "../src/manifest.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { CFG, writeManifest, tmp, claudeTask } from "./helpers/manifest-fixtures.mjs";

const MAP = JSON.stringify({ entries: [{ logical: "C:/code/repo", physical: "/home/u/code/repo" }] });
const CLONE_CFG = { ...CFG, providers: { claude: { enabled: true, allowedRoots: ["/home/u/code", "C:/code", tmpdir()] } } };
const CLONE_IO = { repoToplevel: () => "/home/u/code/repo", mcpTools: () => [] };

function withPathMap(value, fn) {
  const prior = process.env.SWARM_PATH_MAP;
  if (value === undefined) delete process.env.SWARM_PATH_MAP;
  else process.env.SWARM_PATH_MAP = value;
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.SWARM_PATH_MAP;
    else process.env.SWARM_PATH_MAP = prior;
  }
}

test("under a map, a claude.ai connector named in allowedTools is not refused", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "mail", prompt: "search", allowedTools: "Read,mcp__claude_ai_Gmail__search" })] });
    const plan = withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    equal(plan.tasks[0].allowedTools, "Read,mcp__claude_ai_Gmail__search");
    ok(!plan.warnings?.some((w) => /claude_ai/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("under a map, a plugin server named in allowedTools warns instead of refusing", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "harness", prompt: "check", allowedTools: "Read,mcp__plugin_testlab_testlab-aligner__testlab_harness_status" })] });
    const plan = withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO }));
    equal(plan.tasks[0].allowedTools, "Read,mcp__plugin_testlab_testlab-aligner__testlab_harness_status");
    ok(plan.warnings.some((w) => /task 'harness': allowedTools names mcp__plugin_testlab_testlab-aligner, a plugin-provided server/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("under a map, an unknown user-scope server named in allowedTools is still refused", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "scout", prompt: "search", allowedTools: "Read,mcp__scout__search" })] });
    throws(
      () => withPathMap(MAP, () => loadManifest("plan.json", CLONE_CFG, dir, { io: CLONE_IO })),
      (e) => e instanceof ValidationError && e.errors.some((m) => /mcp__scout.*not available on this machine/.test(m)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
