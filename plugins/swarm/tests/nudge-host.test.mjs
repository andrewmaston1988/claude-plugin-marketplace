import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { nudgeEventFor, nudgeOutput } from "../hooks/nudge-host.mjs";
import { parseHookCommand } from "./helpers/hook-commands.mjs";

const CODEX = { turn_id: "turn-1", model: "gpt-6-luna" };
const CLAUDE = {};
const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("routes Codex to Stop and Claude by entrypoint", () => {
  equal(nudgeEventFor(CODEX, {}), "Stop");
  equal(nudgeEventFor(CLAUDE, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }), "Stop");
  equal(nudgeEventFor(CLAUDE, { CLAUDE_CODE_ENTRYPOINT: "cli" }), "UserPromptSubmit");
  equal(nudgeEventFor(CLAUDE, {}), "UserPromptSubmit");
});

test("formats host-specific nudge output", () => {
  deepEqual(nudgeOutput(CODEX, {}, "literal reason"), { decision: "block", reason: "literal reason" });
  deepEqual(nudgeOutput(CLAUDE, { CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, "literal reason"), { decision: "block", reason: "literal reason" });
  deepEqual(nudgeOutput(CLAUDE, { CLAUDE_CODE_ENTRYPOINT: "cli" }, "literal reason"), {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "literal reason" },
  });
});
test("hooks.json registers both nudges for both events", () => {
  const hooks = JSON.parse(readFileSync(`${ROOT}/hooks/hooks.json`, "utf8")).hooks;
  for (const event of ["UserPromptSubmit", "Stop"]) {
    const commands = hooks[event].flatMap((entry) => entry.hooks.map((hook) => hook.command));
    for (const target of ["hooks/grade-nudge.mjs", "hooks/prune-nudge.mjs"]) {
      const matches = commands.map(parseHookCommand).filter((parsed) => parsed && parsed.target === target);
      equal(matches.length, 1, `${event} ${target} registered once`);
      const [parsed] = matches;
      equal(parsed.wrapper, "${CLAUDE_PLUGIN_ROOT}/bin/swarm-hook.cmd", `${event} ${target} wrapper`);
      equal(parsed.event, event, `${event} ${target} event`);
      equal(parsed.posture, "allow", `${event} ${target} posture`);
      equal(parsed.host, "claude", `${event} ${target} host`);
      deepEqual(parsed.argv, [], `${event} ${target} argv`);
    }
  }
});

test("row 13: hooks.json runs the port nudge after both shell events, with its own timeout", () => {
  const hooks = JSON.parse(readFileSync(`${ROOT}/hooks/hooks.json`, "utf8")).hooks;
  for (const event of ["PostToolUse", "PostToolUseFailure"]) {
    const entry = (hooks[event] || []).find((e) => e.matcher === "Bash|PowerShell"
      && e.hooks.some((hook) => parseHookCommand(hook.command)?.target === "hooks/port-nudge.mjs"));
    ok(entry, `${event} must carry a Bash|PowerShell port-nudge entry`);
    const hits = entry.hooks.filter((hook) => parseHookCommand(hook.command)?.target === "hooks/port-nudge.mjs");
    equal(hits.length, 1, `${event} port nudge registered once`);
    const [parsed] = hits.map((hook) => parseHookCommand(hook.command));
    equal(parsed.wrapper, "${CLAUDE_PLUGIN_ROOT}/bin/swarm-hook.cmd", `${event} wrapper`);
    equal(parsed.event, event, `${event} event`);
    equal(parsed.posture, "allow", `${event} posture`);
    equal(parsed.host, "claude", `${event} host`);
    deepEqual(parsed.argv, [], `${event} argv`);
    equal(hits[0].timeout, 30, `${event} timeout`);
  }
});