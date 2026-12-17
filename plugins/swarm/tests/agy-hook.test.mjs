import "./helpers/isolate-home.mjs";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { translateInput, translateOutput } from "../hooks/agy-hook.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ADAPTER = path.join(PLUGIN_ROOT, "hooks", "agy-hook.mjs");

function runBridge(scriptRel, payload, env = process.env) {
  const res = spawnSync(process.execPath, [ADAPTER, scriptRel], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, `${scriptRel} exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

describe("agy-hook protocol translation", () => {
  it("translates run_command foreground and background flags", () => {
    const fg = translateInput({
      hookEventName: "PreToolUse",
      conversationId: "c1",
      cwd: "/repo",
      toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json", WaitMsBeforeAsync: 10000 } },
    });
    assert.equal(fg.session_id, "c1");
    assert.equal(fg.tool_name, "Bash");
    assert.equal(fg.tool_input.command, "swarm run m.json");
    assert.equal(fg.tool_input.run_in_background, false);

    const bg = translateInput({
      hookEventName: "PreToolUse",
      conversationId: "c1",
      toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json", WaitMsBeforeAsync: 500 } },
    });
    assert.equal(bg.tool_input.run_in_background, true);

    const daemon = translateInput({
      hookEventName: "PreToolUse",
      conversationId: "c1",
      toolCall: { name: "run_command", args: { CommandLine: "swarm serve", IsDaemon: true } },
    });
    assert.equal(daemon.tool_input.run_in_background, true);
  });

  it("translates read_file on swarm SKILL.md into a Skill invocation", () => {
    const skill = translateInput({
      hookEventName: "PostToolUse",
      conversationId: "c2",
      toolCall: { name: "read_file", args: { Path: "C:/plugins/swarm/skills/orchestrating-agents/SKILL.md" } },
    });
    assert.equal(skill.tool_name, "Skill");
    assert.deepEqual(skill.tool_input, { skill: "orchestrating-agents" });

    const normal = translateInput({
      hookEventName: "PostToolUse",
      conversationId: "c2",
      toolCall: { name: "read_file", args: { Path: "C:/repo/README.md" } },
    });
    assert.equal(normal.tool_name, "Read");
    assert.deepEqual(normal.tool_input, { file_path: "C:/repo/README.md" });
  });

  it("translates Stop continuationActive and hook outputs", () => {
    const stopIn = translateInput({
      hookEventName: "Stop",
      conversationId: "c3",
      continuationActive: true,
    });
    assert.equal(stopIn.stop_hook_active, true);

    assert.deepEqual(
      translateOutput("PreToolUse", JSON.stringify({
        hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "blocked" },
      })),
      { decision: "deny", reason: "blocked" },
    );
    assert.deepEqual(translateOutput("PreToolUse", ""), { decision: "allow" });

    assert.deepEqual(
      translateOutput("SessionStart", JSON.stringify({
        hookSpecificOutput: { additionalContext: "hello" },
      })),
      { injectSteps: [{ systemMessage: { systemMessage: "hello" } }] },
    );
    assert.deepEqual(translateOutput("SessionStart", ""), {});

    assert.deepEqual(
      translateOutput("Stop", JSON.stringify({ decision: "block", reason: "grade first" })),
      { decision: "continue", reason: "grade first" },
    );
    assert.deepEqual(translateOutput("Stop", ""), { decision: "allow" });
    assert.deepEqual(translateOutput("PostToolUse", "{}"), {});
  });
});

describe("agy-hook end-to-end with swarm hooks", () => {
  it("enforces output-guard and skill-ack + dispatch-gate", () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-agy-hook-"));
    try {
      const env = { ...process.env, SWARM_HOME: tmpHome };
      // Every leaf-guard hook allows inside a swarm leaf, and SWARM_LEAF is inherited by
      // whatever runs this suite. These rows are the guards as an operator's own session
      // meets them, so the leaf marker is cleared rather than inherited.
      delete env.SWARM_LEAF;
      const conv = "agy-test-conv";

      const piped = runBridge("./hooks/output-guard.mjs", {
        hookEventName: "PreToolUse",
        conversationId: conv,
        toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json | head" } },
      }, env);
      assert.equal(piped.decision, "deny");

      const bare = runBridge("./hooks/output-guard.mjs", {
        hookEventName: "PreToolUse",
        conversationId: conv,
        toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json" } },
      }, env);
      assert.equal(bare.decision, "allow");

      const beforeAck = runBridge("./hooks/dispatch-gate.mjs", {
        hookEventName: "PreToolUse",
        conversationId: conv,
        toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json", WaitMsBeforeAsync: 500 } },
      }, env);
      assert.equal(beforeAck.decision, "deny");

      for (const s of ["swarm", "orchestrating-agents", "executing-swarms"]) {
        const ack = runBridge("./hooks/skill-ack.mjs", {
          hookEventName: "PostToolUse",
          conversationId: conv,
          toolCall: { name: "read_file", args: { Path: path.join(PLUGIN_ROOT, "skills", s, "SKILL.md") } },
        }, env);
        assert.deepEqual(ack, {});
      }

      const fg = runBridge("./hooks/dispatch-gate.mjs", {
        hookEventName: "PreToolUse",
        conversationId: conv,
        toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json --confirm 0123456789ab", WaitMsBeforeAsync: 10000 } },
      }, env);
      assert.equal(fg.decision, "deny");

      // Only a confirmed run is a dispatch; the bare preview above never is.
      const bg = runBridge("./hooks/dispatch-gate.mjs", {
        hookEventName: "PreToolUse",
        conversationId: conv,
        toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json --confirm 0123456789ab", WaitMsBeforeAsync: 500 } },
      }, env);
      assert.equal(bg.decision, "allow");
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("ships valid Antigravity plugin manifest and root hooks.json", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, ".antigravity-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "swarm");
    assert.ok(manifest.version);

    const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
    assert.ok(hooks.swarm?.PreToolUse?.length > 0);
    assert.ok(hooks.swarm?.PostToolUse?.length > 0);
    assert.ok(hooks.swarm?.SessionStart?.length > 0);
    assert.ok(hooks.swarm?.Stop?.length > 0);
  });
});
