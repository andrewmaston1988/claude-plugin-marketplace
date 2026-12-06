import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, ok, throws } from "node:assert/strict";
import { rmSync } from "node:fs";
import { ValidationError } from "../src/manifest.mjs";
import { loadManifest } from "./helpers/repo-io.mjs";
import { CFG, writeManifest, tmp, claudeTask } from "./helpers/manifest-fixtures.mjs";

const IO = { mcpTools: () => [] };

// isolate-home clears WSL_DISTRO_NAME; these checks run only in a distro.
function inDistro(fn) {
  const prior = process.env.WSL_DISTRO_NAME;
  process.env.WSL_DISTRO_NAME = "my-distro";
  try {
    return fn();
  } finally {
    if (prior === undefined) delete process.env.WSL_DISTRO_NAME;
    else process.env.WSL_DISTRO_NAME = prior;
  }
}

test("in a distro, a claude.ai connector named in allowedTools is not refused", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "mail", prompt: "search", allowedTools: "Read,mcp__claude_ai_Gmail__search" })] });
    const plan = inDistro(() => loadManifest("plan.json", CFG, dir, { io: IO }));
    equal(plan.tasks[0].allowedTools, "Read,mcp__claude_ai_Gmail__search");
    ok(!plan.warnings?.some((w) => /claude_ai/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in a distro, a plugin server named in allowedTools warns instead of refusing", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "harness", prompt: "check", allowedTools: "Read,mcp__plugin_testlab_testlab-aligner__testlab_harness_status" })] });
    const plan = inDistro(() => loadManifest("plan.json", CFG, dir, { io: IO }));
    equal(plan.tasks[0].allowedTools, "Read,mcp__plugin_testlab_testlab-aligner__testlab_harness_status");
    ok(plan.warnings.some((w) => /task 'harness': allowedTools names mcp__plugin_testlab_testlab-aligner, a plugin-provided server/.test(w)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in a distro, an unknown user-scope server named in allowedTools is still refused", () => {
  const dir = tmp();
  try {
    writeManifest(dir, { tasks: [claudeTask({ id: "scout", prompt: "search", allowedTools: "Read,mcp__scout__search" })] });
    throws(
      () => inDistro(() => loadManifest("plan.json", CFG, dir, { io: IO })),
      (e) => e instanceof ValidationError && e.errors.some((m) => /mcp__scout.*not available on this machine/.test(m)),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
