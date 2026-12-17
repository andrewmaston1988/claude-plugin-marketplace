// PreToolUse write-guard emitter for Claude leaves. Kept in `src/` so the hook body
// (`hooks/leaf-write-guard.mjs`) can be removed once Stage 1 finishes while Claude leaf
// settings keep injecting the wrapper command.
import { fileURLToPath } from "node:url";

export const WRITE_GUARD_MATCHER = "Write|Edit|NotebookEdit";
export const WRAPPER_PATH = fileURLToPath(new URL("../bin/swarm-hook.cmd", import.meta.url));

// The command string this guard is injected as. Quote every path: the runner
// executes this through a shell, and a Windows run home sits under a user profile
// whose name routinely holds a space.
export function guardCommand(roots) {
  return [
    `"${WRAPPER_PATH}"`,
    "PreToolUse",
    "allow",
    "claude",
    "hooks/leaf-write-guard.mjs",
    ...roots.map((r) => `"${r}"`),
  ].join(" ");
}

// Merge the guard into a task's effective settings so the ENGINE's entry survives
// whatever the task authored.
export function applyWriteGuard(settings, roots) {
  if (!Array.isArray(roots) || !roots.length) return settings;
  const entry = { matcher: WRITE_GUARD_MATCHER, hooks: [{ type: "command", command: guardCommand(roots) }] };
  const prior = settings?.hooks?.PreToolUse;
  const existing = prior === undefined ? [] : Array.isArray(prior) ? prior : [prior];
  return { ...(settings || {}), hooks: { ...(settings?.hooks || {}), PreToolUse: [entry, ...existing] } };
}
