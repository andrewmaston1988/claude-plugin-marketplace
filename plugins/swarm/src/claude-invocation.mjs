import { CONTEXT_WINDOW_1M } from "./contracts.mjs";
import { deepMerge } from "./config.mjs";
import { loadPathMap, pathPreamble } from "./path-map.mjs";
import { applyWriteGuard } from "../hooks/leaf-write-guard.mjs";

// A verifier only reads and judges, so it loads just the built-in tools it was given:
// `--allowedTools` pre-approves but still ships every schema, `--tools` narrows the set.
// `--tools` takes bare names, so a permission pattern (`Bash(git log:*)`) lists as `Bash`.
// ToolSearch stays, or MCP schemas cannot be deferred and load in full. Slash commands go
// unless the leaf names Skill. Writers keep the full set.
function verifierProfile(task, allowed) {
  if (task.role !== "verifier") return [];
  const names = [...new Set([...allowed.map((t) => t.replace(/\(.*\)$/, "").trim()), "ToolSearch"])];
  return [
    "--tools", names.join(","),
    ...(names.includes("Skill") ? [] : ["--disable-slash-commands"]),
  ];
}

// The Claude CLI invocation, shared by every provider that dispatches through it.
// `--max-budget-usd` is NEVER added: proxied dispatch costs $0 but Claude Code
// would meter Anthropic pricing on tokens and trip the ceiling mid-task.
// `oneMillionEnv` is the provider's call, not an id test: only `claude` sets it.
// Reads the path map from process.env and the leaf plugin dir from `env`.
export function claudeCliArgs(task, prompt, cfg, { oneMillionEnv = false, env = {} } = {}) {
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
  // Every leaf: the default output style (a leaf's voice is its prompt and `returns`),
  // and the configured plugin off list. Merged last, so a task's own settings cannot
  // switch either back.
  const leafSettings = {
    outputStyle: "default",
    ...(Array.isArray(task.pluginsOff) && task.pluginsOff.length && {
      enabledPlugins: Object.fromEntries(task.pluginsOff.map((id) => [id, false])),
    }),
  };
  const settings = deepMerge(deepMerge(deepMerge(base || {}, taskSettings || {}), mcpSettings || {}), leafSettings);
  // `[1m]` is matched by the CLI on the model name; provider endpoints still need
  // the bare id, so this suffix must never reach ANTHROPIC_MODEL.
  const cliModel = task.contextWindow === CONTEXT_WINDOW_1M ? `${task.model}[1m]` : task.model;
  // A resumed session already holds the preamble from its first turn.
  const preamble = task.resume ? "" : pathPreamble(loadPathMap());
  const leafPrompt = preamble ? preamble + prompt : prompt;
  // stream-json lets the engine extract the final result text and per-turn
  // token usage from stdout; --verbose is mandatory with -p for this format.
  const allowed = [...new Set([...String(task.allowedTools || "").split(",").map((t) => t.trim()), ...(task.returns ? ["StructuredOutput"] : [])].filter(Boolean))];
  const args = [
    "-p", leafPrompt,
    "--model", cliModel,
    "--effort", task.effort ?? "medium",
    // The only name dispatch adds: `--json-schema` creates a StructuredOutput tool the
    // CLI never lists, and off bypass mode an unlisted tool is denied. Skill and the
    // MCP servers are NOT added here — they are the default normalize fills in when an
    // author names no list, so an explicit list really does replace it.
    "--allowedTools", allowed.join(","),
    // A shell env var LOSES to the user's settings.json env block, and Claude Code
    // has no [1m] model alias — --settings is highest-precedence in the CLI's
    // settings chain, so it's the only route that overrides that block per-leaf.
    "--settings", JSON.stringify(settings),
    // Cwd, env and memory paths move out of the cached system prompt, so repeat leaves
    // in one directory read their whole setup from cache.
    "--exclude-dynamic-system-prompt-sections",
    ...verifierProfile(task, allowed),
    // interrogation path: continue an existing leaf session (`swarm ask`)
    ...(task.resume ? ["--resume", task.resume] : []),
    "--output-format", "stream-json", "--verbose",
    // The CLI hands the model a StructuredOutput tool built from this schema, so a
    // leaf is bound to the shape from its first turn instead of only at the re-ask.
    ...(task.returns ? ["--json-schema", JSON.stringify(task.returns)] : []),
    // A WSL leaf loads the distro's plugin copy, not the Windows install.
    ...(env.SWARM_LEAF_PLUGIN_DIR ? ["--plugin-dir", env.SWARM_LEAF_PLUGIN_DIR] : []),
  ];
  return { args, cliModel };
}

// Plain `claude -p …` for the `claude` provider.
export function buildClaudeInvocation(task, prompt, cfg = {}, env = {}) {
  const { args } = claudeCliArgs(task, prompt, cfg, { oneMillionEnv: true, env });
  return { argv: [cfg.claudePath || "claude", ...args], env: {}, runner: "claude", parser: "claude" };
}
