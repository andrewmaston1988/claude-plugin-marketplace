import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_ROOT, runBoth, runEntry, writeFile } from "./helpers/hook-entry.mjs";

const eq = assert.equal;
const de = assert.deepEqual;

function assertParity(name, spec, setup = null) {
  const { node, rust } = runBoth(spec, setup);
  eq(rust.status, node.status, `${name}: exit code mismatch (rust=${rust.status} node=${node.status})`);
  eq(rust.stdout, node.stdout, `${name}: stdout mismatch`);
  de(rust.state, node.state, `${name}: state mismatch`);
}

test("parity: leaf-guard (non-leaf, bang-alias cases, guardless, unparseable)", () => {
  assertParity("non-leaf", { target: "hooks/leaf-guard.mjs", stdin: "{}" });
  const fixture = JSON.parse(readFileSync(join(PLUGIN_ROOT, "tests/fixtures/bang-alias-cases.json"), "utf8"));
  for (const c of fixture.cases.filter((x) => x.host === "claude")) {
    assertParity(`bang:${c.name}`, {
      target: "hooks/leaf-guard.mjs",
      env: { SWARM_LEAF: "1" },
      stdin: c.stdin,
    });
  }
  assertParity("guard-unparseable-fail-closed", {
    target: "hooks/leaf-guard.mjs",
    env: { SWARM_LEAF: "1", SWARM_LEAF_GUARD: "exit 0" },
    stdin: "{not json",
  });
  assertParity("guard-allow", {
    target: "hooks/leaf-guard.mjs",
    env: { SWARM_LEAF: "1", SWARM_LEAF_GUARD: "exit 0" },
    stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo ok" } }),
  });
  assertParity("guard-exit-2-deny", {
    target: "hooks/leaf-guard.mjs",
    env: { SWARM_LEAF: "1", SWARM_LEAF_GUARD: "exit 2" },
    stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "cargo test" } }),
  });
});

test("parity: leaf-write-guard (argv roots, env roots, Write/Edit/NotebookEdit/apply_patch)", () => {
  const root = mkdtempSync(join(tmpdir(), "swarm-wg-root-"));
  const outside = mkdtempSync(join(tmpdir(), "swarm-wg-out-"));
  try {
    assertParity("no-roots-fail-open", {
      target: "hooks/leaf-write-guard.mjs",
      stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: join(outside, "a.txt") } }),
    });
    assertParity("argv-inside", {
      target: "hooks/leaf-write-guard.mjs",
      args: [root],
      stdin: JSON.stringify({ tool_name: "Write", tool_input: { file_path: join(root, "sub/a.txt") } }),
    });
    assertParity("argv-outside", {
      target: "hooks/leaf-write-guard.mjs",
      args: [root],
      stdin: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: join(outside, "a.txt") } }),
    });
    assertParity("notebook-outside", {
      target: "hooks/leaf-write-guard.mjs",
      args: [root],
      stdin: JSON.stringify({ tool_name: "NotebookEdit", tool_input: { notebook_path: join(outside, "nb.ipynb") } }),
    });
    assertParity("env-apply-patch-outside", {
      target: "hooks/leaf-write-guard.mjs",
      env: { SWARM_WRITE_GUARD_ROOTS: JSON.stringify([root]) },
      stdin: JSON.stringify({
        tool_name: "apply_patch",
        cwd: outside,
        tool_input: { command: "*** Begin Patch\n*** Update File: bad.txt\n*** End Patch" },
      }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("parity: foreground-guard", () => {
  for (const [name, env, payload] of [
    ["non-leaf", {}, { tool_name: "Bash", tool_input: { run_in_background: true } }],
    ["leaf-bg-true", { SWARM_LEAF: "1" }, { tool_name: "Bash", tool_input: { run_in_background: true } }],
    ["leaf-bg-false", { SWARM_LEAF: "1" }, { tool_name: "Bash", tool_input: { run_in_background: false } }],
    ["leaf-wrong-tool", { SWARM_LEAF: "1" }, { tool_name: "Read", tool_input: { run_in_background: true } }],
  ]) {
    assertParity(name, { target: "hooks/foreground-guard.mjs", env, stdin: JSON.stringify(payload) });
  }
});

test("parity: output-guard", () => {
  for (const [name, env, payload] of [
    ["leaf-allows-pipe", { SWARM_LEAF: "1" }, { tool_name: "Bash", tool_input: { command: "swarm run m.json | head" } }],
    ["piped-run", {}, { tool_name: "Bash", tool_input: { command: "swarm run m.json | head" } }],
    ["piped-perf", {}, { tool_name: "PowerShell", tool_input: { command: "swarm perf | Select-Object -First 5" } }],
    ["redirect-allowed", {}, { tool_name: "Bash", tool_input: { command: "swarm run m.json > out.txt" } }],
    ["quoted-pipe-allowed", {}, { tool_name: "Bash", tool_input: { command: 'echo "swarm run m.json | head"' } }],
    ["process-sub-denied", {}, { tool_name: "Bash", tool_input: { command: "swarm perf >(cat)" } }],
    ["logical-or-allowed", {}, { tool_name: "Bash", tool_input: { command: "swarm perf || true" } }],
  ]) {
    assertParity(name, { target: "hooks/output-guard.mjs", env, stdin: JSON.stringify(payload) });
  }
});

test("parity: skill-ack and dispatch-gate (Claude + Codex)", () => {
  const sid = "parity-session-1";
  assertParity("skill-ack-swarm", {
    target: "hooks/skill-ack.mjs",
    event: "PostToolUse",
    stdin: JSON.stringify({ session_id: sid, tool_name: "Skill", tool_input: { skill: "swarm:swarm" } }),
  });
  assertParity("skill-ack-codex-read", {
    target: "hooks/skill-ack.mjs",
    event: "PostToolUse",
    stdin: JSON.stringify({
      session_id: sid,
      turn_id: "t1",
      model: "gpt-5",
      tool_name: "Bash",
      tool_input: { command: "cat plugins/swarm/skills/orchestrating-agents/SKILL.md" },
    }),
  });
  assertParity("dispatch-gate-no-markers", {
    target: "hooks/dispatch-gate.mjs",
    stdin: JSON.stringify({ session_id: sid, tool_name: "Bash", tool_input: { command: "swarm run m.json --confirm abc123", run_in_background: true } }),
  });
  assertParity("dispatch-gate-foreground-denied", {
    target: "hooks/dispatch-gate.mjs",
    stdin: JSON.stringify({ session_id: sid, tool_name: "Bash", tool_input: { command: "swarm run m.json --confirm abc123", run_in_background: false } }),
  }, (home) => {
    for (const s of ["swarm", "orchestrating-agents", "executing-swarms"]) {
      runEntry("node", {
        target: "hooks/skill-ack.mjs",
        stateDir: home,
        stdin: JSON.stringify({ session_id: sid, tool_name: "Skill", tool_input: { skill: s } }),
      });
    }
  });
  assertParity("dispatch-gate-passing-confirm-records-token", {
    target: "hooks/dispatch-gate.mjs",
    stdin: JSON.stringify({ session_id: sid, tool_name: "Bash", tool_input: { command: "swarm run m.json --confirm abc123", run_in_background: true } }),
  }, (home) => {
    for (const s of ["swarm", "orchestrating-agents", "executing-swarms"]) {
      runEntry("node", {
        target: "hooks/skill-ack.mjs",
        stateDir: home,
        stdin: JSON.stringify({ session_id: sid, tool_name: "Skill", tool_input: { skill: s } }),
      });
    }
  });
});

test("parity: agent-nudge and workflow-nudge", () => {
  assertParity("agent-nudge-unpinned", {
    target: "hooks/agent-nudge.mjs",
    stdin: JSON.stringify({ session_id: "s1", tool_input: { subagent_type: "Explore" } }),
  });
  assertParity("agent-nudge-pinned", {
    target: "hooks/agent-nudge.mjs",
    stdin: JSON.stringify({ session_id: "s1", tool_input: { model: "haiku" } }),
  });
  assertParity("agent-nudge-standing-block", {
    target: "hooks/agent-nudge.mjs",
    stdin: JSON.stringify({ session_id: "s1", tool_input: {} }),
  }, (home) => writeFile(home, "config.json", JSON.stringify({ swarm: { always: true } })));

  assertParity("workflow-nudge-unarmed", {
    target: "hooks/workflow-nudge.mjs",
    stdin: JSON.stringify({ session_id: "s1" }),
  });
  assertParity("workflow-nudge-armed", {
    target: "hooks/workflow-nudge.mjs",
    stdin: JSON.stringify({ session_id: "s1" }),
  }, (home) => writeFile(home, "config.json", JSON.stringify({ allowedRoots: ["C:/code"] })));
});

test("parity: agy-hook and cursor-hook adapters", () => {
  assertParity("agy-output-guard-deny", {
    target: "hooks/agy-hook.mjs",
    host: "antigravity",
    args: ["./hooks/output-guard.mjs"],
    stdin: JSON.stringify({
      hookEventName: "PreToolUse",
      conversationId: "conv-1",
      toolCall: { name: "run_command", args: { CommandLine: "swarm run m.json | head", WaitMsBeforeAsync: 10000 } },
    }),
  });
  assertParity("agy-read-skill-ack", {
    target: "hooks/agy-hook.mjs",
    host: "antigravity",
    event: "PostToolUse",
    args: ["./hooks/skill-ack.mjs"],
    stdin: JSON.stringify({
      hookEventName: "PostToolUse",
      conversationId: "conv-1",
      toolCall: { name: "read_file", args: { Path: "/repo/skills/swarm/SKILL.md" } },
    }),
  });
  assertParity("cursor-bang-alias-deny", {
    target: "hooks/cursor-hook.mjs",
    host: "cursor",
    posture: "deny",
    stdin: JSON.stringify({ command: "git -c alias.x=!echo hi x" }),
  });
  assertParity("cursor-allow", {
    target: "hooks/cursor-hook.mjs",
    host: "cursor",
    posture: "deny",
    stdin: JSON.stringify({ command: "git status" }),
  });
});

test("no-Node: all 10 Stage 1a native targets run with an empty PATH", () => {
  const targets = JSON.parse(readFileSync(join(PLUGIN_ROOT, "tests/fixtures/native-hook-targets.json"), "utf8"));
  const stateDir = mkdtempSync(join(tmpdir(), "swarm-no-node-state-"));
  try {
    for (const name of targets) {
      const target = `hooks/${name}`;
      const isCursor = name === "cursor-hook.mjs";
      const isAgy = name === "agy-hook.mjs";
      const r = runEntry("rust", {
        target,
        host: isCursor ? "cursor" : isAgy ? "antigravity" : "claude",
        args: isAgy ? ["./hooks/output-guard.mjs"] : [],
        stdin: isCursor ? JSON.stringify({ command: "git status" }) : "{}",
        stateDir,
        noNode: true,
      });
      eq(r.status, 0, `${name} failed without Node: stderr=${r.stderr}`);
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
