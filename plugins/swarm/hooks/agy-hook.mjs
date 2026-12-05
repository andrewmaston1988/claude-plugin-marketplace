#!/usr/bin/env node
// Adapter that bridges Antigravity's camelCase hook protocol to the swarm plugin's
// Claude Code hook scripts without duplicating hook logic.
//
// Usage in hooks.json:
//   node "./hooks/agy-hook.mjs" ./hooks/dispatch-gate.mjs
import { spawnSync } from "node:child_process";
import path from "node:path";

const SKILLS_RE = /skills[\\/](swarm|orchestrating-agents|executing-swarms)[\\/]SKILL\.md$/i;

export function translateInput(agy) {
  const event = String(agy?.hookEventName || "");
  const out = {
    session_id: String(agy?.conversationId || ""),
    hook_event_name: event,
    cwd: agy?.cwd || agy?.workspacePaths?.[0] || process.cwd(),
  };

  if (event === "Stop") {
    out.stop_hook_active = agy?.continuationActive === true;
  }

  const tc = agy?.toolCall;
  if (tc && typeof tc === "object") {
    const name = String(tc.name || "");
    const args = tc.args && typeof tc.args === "object" ? tc.args : {};

    if (name === "run_command") {
      out.tool_name = "Bash";
      const waitMs = typeof args.WaitMsBeforeAsync === "number" ? args.WaitMsBeforeAsync : 10000;
      out.tool_input = {
        command: String(args.CommandLine || ""),
        run_in_background: waitMs <= 500 || args.IsDaemon === true,
      };
    } else if (name === "read_file") {
      const m = SKILLS_RE.exec(String(args.Path || ""));
      if (m) {
        out.tool_name = "Skill";
        out.tool_input = { skill: m[1].toLowerCase() };
      } else {
        out.tool_name = "Read";
        out.tool_input = { file_path: String(args.Path || "") };
      }
    } else {
      out.tool_name = name;
      out.tool_input = args;
    }
  }

  return out;
}

export function translateOutput(event, rawStdout) {
  let parsed = null;
  const trimmed = String(rawStdout || "").trim();
  if (trimmed) {
    try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
  }

  if (event === "PreToolUse") {
    const hso = parsed?.hookSpecificOutput;
    if (hso?.permissionDecision === "deny") {
      return {
        decision: "deny",
        reason: String(hso.permissionDecisionReason || "Denied by swarm hook"),
      };
    }
    return { decision: "allow" };
  }

  if (event === "SessionStart") {
    const ctx = parsed?.hookSpecificOutput?.additionalContext;
    if (typeof ctx === "string" && ctx.length > 0) {
      return {
        injectSteps: [{ systemMessage: { systemMessage: ctx } }],
      };
    }
    return {};
  }

  if (event === "Stop") {
    if (parsed?.decision === "block") {
      return {
        decision: "continue",
        reason: String(parsed.reason || ""),
      };
    }
    return { decision: "allow" };
  }

  return {};
}

async function main() {
  const targetRel = process.argv[2];
  if (!targetRel) {
    process.stdout.write("{}\n");
    process.exit(0);
  }

  let stdin = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) stdin += chunk;

  let agy = {};
  try { agy = JSON.parse(stdin); } catch { agy = {}; }

  const event = String(agy?.hookEventName || "");
  const translated = translateInput(agy);
  const targetAbs = path.resolve(targetRel);

  const childEnv = event === "Stop"
    ? { ...process.env, CLAUDE_CODE_ENTRYPOINT: "sdk-agy" }
    : process.env;

  const res = spawnSync(process.execPath, [targetAbs], {
    input: JSON.stringify(translated),
    encoding: "utf8",
    env: childEnv,
    timeout: 25000,
  });

  const out = translateOutput(event, res.stdout);
  process.stdout.write(JSON.stringify(out) + "\n");
  process.exit(0);
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  main().catch(() => {
    process.stdout.write("{}\n");
    process.exit(0);
  });
}
