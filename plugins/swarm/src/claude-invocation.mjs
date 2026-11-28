import { CONTEXT_WINDOW_1M } from "./contracts.mjs";
import { deepMerge } from "./config.mjs";
import { applyWriteGuard } from "../hooks/leaf-write-guard.mjs";

// The Claude CLI invocation, shared by every provider that dispatches through it.
// `--max-budget-usd` is NEVER added: non-Claude dispatch routes through a proxy
// where real cost is $0 but Claude Code would still meter Anthropic pricing on
// token counts and trip the ceiling mid-task; Claude dispatch is interactive-
// supervised, so the manifest preview is the budget gate.
//
// `oneMillionEnv` is the provider's call, not an id test: only the `claude`
// provider may turn the 1M-context env on from `cfg.disable1mContext`.
export function claudeCliArgs(task, prompt, cfg, { oneMillionEnv = false } = {}) {
  // The engine's typed write targets reach this runner as a flat root list: the
  // injected PreToolUse guard treats an exact path as inside its own root, so a
  // `file` target confines writes to that one file and a `directory` target to
  // that subtree. Merged through applyWriteGuard so a task's own PreToolUse hooks
  // cannot displace the engine's entry.
  const writePaths = Array.isArray(task.writeRoots)
    ? task.writeRoots.map((target) => target?.path).filter((p) => typeof p === "string" && p)
    : [];
  const taskSettings = writePaths.length ? applyWriteGuard(task.settings, writePaths) : task.settings;
  // disable1mContext: false means the CONFIG default is the 1M window; a task's
  // own `settings` still wins (deepMerge, task second) so a leaf can opt back
  // out (or in) regardless of the operator's default.
  const base = oneMillionEnv && cfg.disable1mContext === false
    ? { env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "0" } }
    : null;
  // The engine's MCP off list merges LAST, like the write guard: a task's own
  // settings must not be able to displace which servers its leaf starts.
  const mcpSettings = Array.isArray(task.mcpOff) && task.mcpOff.length
    ? { deniedMcpServers: task.mcpOff.map((serverName) => ({ serverName })) }
    : null;
  const settings = base || taskSettings || mcpSettings
    ? deepMerge(deepMerge(base || {}, taskSettings || {}), mcpSettings || {})
    : null;
  // `[1m]` is matched by the CLI on the model name; provider endpoints still need
  // the bare id, so this suffix must never reach ANTHROPIC_MODEL.
  const cliModel = task.contextWindow === CONTEXT_WINDOW_1M ? `${task.model}[1m]` : task.model;
  // stream-json lets the engine extract the final result text and per-turn
  // token usage from stdout; --verbose is mandatory with -p for this format.
  const args = [
    "-p", prompt,
    "--model", cliModel,
    "--effort", task.effort ?? "medium",
    // The only name dispatch adds: `--json-schema` creates a StructuredOutput tool the
    // CLI never lists, and off bypass mode an unlisted tool is denied. Skill and the
    // MCP servers are NOT added here — they are the default normalize fills in when an
    // author names no list, so an explicit list really does replace it.
    "--allowedTools", [...new Set([...String(task.allowedTools || "").split(",").map((t) => t.trim()), ...(task.returns ? ["StructuredOutput"] : [])].filter(Boolean))].join(","),
    // A shell env var LOSES to the user's settings.json env block, and Claude Code
    // has no [1m] model alias — --settings is highest-precedence in the CLI's
    // settings chain, so it's the only route that overrides that block per-leaf.
    ...(settings ? ["--settings", JSON.stringify(settings)] : []),
    // interrogation path: continue an existing leaf session (`swarm ask`)
    ...(task.resume ? ["--resume", task.resume] : []),
    "--output-format", "stream-json", "--verbose",
    // The CLI hands the model a StructuredOutput tool built from this schema, so a
    // leaf is bound to the shape from its first turn instead of only at the re-ask.
    ...(task.returns ? ["--json-schema", JSON.stringify(task.returns)] : []),
  ];
  return { args, cliModel };
}

// Plain `claude -p …` for the `claude` provider.
export function buildClaudeInvocation(task, prompt, cfg = {}) {
  const { args } = claudeCliArgs(task, prompt, cfg, { oneMillionEnv: true });
  return { argv: [cfg.claudePath || "claude", ...args], env: {}, runner: "claude", parser: "claude" };
}
