import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installCursorHooks, installCursorShellGrant, installCursorTreeConfig } from "../src/cursor.mjs";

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
      const restore = installCursorHooks(tree, { platform, wrapper: "/plugin/bin/swarm-hook.cmd" });
      const { command } = JSON.parse(readFileSync(join(tree, ".cursor", "hooks.json"), "utf8")).hooks.beforeShellExecution[0];
      restore();
      return command;
    };
    equal(commandOn("win32"), '& "/plugin/bin/swarm-hook.cmd" PreToolUse deny cursor hooks/leaf-guard.mjs');
    equal(commandOn("linux"), '"/plugin/bin/swarm-hook.cmd" PreToolUse deny cursor hooks/leaf-guard.mjs');
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test("a Cursor leaf gets a per-tree cli.json granting Shell(*)", () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-grant-"));
  try {
    const restore = installCursorShellGrant(tree);
    const config = JSON.parse(readFileSync(join(tree, ".cursor", "cli.json"), "utf8"));
    deepEqual(config.permissions.allow, ["Shell(*)"]);
    deepEqual(config.permissions.deny, []);
    restore();
    equal(existsSync(join(tree, ".cursor")), false, "the created directory is removed");
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test("an existing cli.json is merged and restored byte-exact", () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-grant-"));
  const original = '{\n  "permissions": {\n    "deny": [\n      "Shell(rm)"\n    ],\n    "allow": [\n      "Read(**)"\n    ]\n  },\n  "editor": { "tabSize": 2 }\n}\n';
  try {
    mkdirSync(join(tree, ".cursor"), { recursive: true });
    writeFileSync(join(tree, ".cursor", "cli.json"), original);
    const restore = installCursorShellGrant(tree);
    const merged = JSON.parse(readFileSync(join(tree, ".cursor", "cli.json"), "utf8"));
    deepEqual(merged.permissions.allow, ["Read(**)", "Shell(*)"], "existing allows are kept");
    deepEqual(merged.permissions.deny, ["Shell(rm)"], "the deny list is untouched");
    deepEqual(merged.editor, { tabSize: 2 }, "other keys are kept");
    restore();
    equal(readFileSync(join(tree, ".cursor", "cli.json"), "utf8"), original, "the prior bytes are restored");
  } finally { rmSync(tree, { recursive: true, force: true }); }
});

test("hooks.json and cli.json are both restored when installed together", () => {
  const tree = mkdtempSync(join(tmpdir(), "cursor-grant-"));
  try {
    const restore = installCursorTreeConfig(tree, { node: "/usr/bin/node" });
    ok(existsSync(join(tree, ".cursor", "hooks.json")), "hooks written");
    ok(existsSync(join(tree, ".cursor", "cli.json")), "grant written");
    restore();
    equal(existsSync(join(tree, ".cursor", "hooks.json")), false, "hooks removed");
    equal(existsSync(join(tree, ".cursor", "cli.json")), false, "grant removed");
    equal(existsSync(join(tree, ".cursor")), false, "the created directory is removed");
  } finally { rmSync(tree, { recursive: true, force: true }); }
});
