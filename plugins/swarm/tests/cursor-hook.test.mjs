import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, match } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toLeafGuardPayload, toCursorResponse } from "../hooks/cursor-hook.mjs";
import { installCursorHooks } from "../src/cursor.mjs";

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

// Cursor may not pass the leaf's env to hook processes; the hook lives only in leaf trees.
test("the Cursor hook denies a ! alias even when SWARM_LEAF is not in its env", () => {
  const env = { ...process.env };
  delete env.SWARM_LEAF;
  delete env.SWARM_LEAF_GUARD;
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ command: "git -c alias.t='!cargo test' t" }), env, encoding: "utf8" });
  equal(r.status, 2, r.stderr);
  equal(JSON.parse(r.stdout).permission, "deny");
});

// The hooks file's command must parse in the shell Cursor runs it with: PowerShell on Windows.
test("the installed hook command runs under PowerShell on Windows", { skip: process.platform !== "win32" }, () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-hook-ps-"));
  try {
    installCursorHooks(tree, { platform: "win32" });
    const { command } = JSON.parse(readFileSync(join(tree, ".cursor", "hooks.json"), "utf8")).hooks.beforeShellExecution[0];
    const r = spawnSync("powershell.exe", ["-NoProfile", "-Command", command], { input: JSON.stringify({ command: "git -c alias.t='!x' t" }), encoding: "utf8" });
    // -Command folds a native exit 2 into 1; the deny body is what proves the hook ran.
    equal(/ParserError|Unexpected token/.test(r.stderr), false, r.stderr);
    equal(JSON.parse(r.stdout).permission, "deny");
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test("the hook command takes PowerShell's call operator only on Windows", () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-hook-cmd-"));
  try {
    const commandOn = (platform) => {
      const restore = installCursorHooks(tree, { platform, node: "/usr/bin/node" });
      const { command } = JSON.parse(readFileSync(join(tree, ".cursor", "hooks.json"), "utf8")).hooks.beforeShellExecution[0];
      restore();
      return command;
    };
    match(commandOn("win32"), /^& "\/usr\/bin\/node" "/);
    match(commandOn("linux"), /^"\/usr\/bin\/node" "/);
  } finally { rmSync(tree, { recursive: true, force: true }); }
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
