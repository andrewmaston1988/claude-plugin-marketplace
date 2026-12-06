import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { toLeafGuardPayload, toCursorResponse } from "../hooks/cursor-hook.mjs";

const hook = fileURLToPath(new URL("../hooks/cursor-hook.mjs", import.meta.url));
const runHook = (payload, extra = {}) => {
  const env = { ...process.env, SWARM_LEAF: "1", ...extra };
  delete env.SWARM_LEAF_GUARD;
  return spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env, encoding: "utf8" });
};

test("a Cursor beforeShellExecution payload becomes a leaf-guard Bash call", () => {
  deepEqual(toLeafGuardPayload({ command: "cargo test", cwd: "/t", sandbox: false, tool_use_id: "x" }), { tool_name: "Bash", tool_input: { command: "cargo test" } });
});

test("a leaf-guard deny becomes a Cursor deny with exit 2; allow exits 0", () => {
  const denied = toCursorResponse({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } });
  deepEqual(denied, { exit: 2, body: { permission: "deny", user_message: "no", agent_message: "no" } });
  deepEqual(toCursorResponse(null), { exit: 0, body: { permission: "allow" } });
});

test("the Cursor hook process denies a ! alias and allows an ordinary command", () => {
  const denied = runHook({ command: "git -c alias.t='!cargo test' t", cwd: process.cwd() });
  equal(denied.status, 2, denied.stderr);
  equal(JSON.parse(denied.stdout).permission, "deny");
  match(JSON.parse(denied.stdout).agent_message, /directly/);
  const allowed = runHook({ command: "git status", cwd: process.cwd() });
  equal(allowed.status, 0, allowed.stderr);
  equal(JSON.parse(allowed.stdout).permission, "allow");
});
