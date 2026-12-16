// Windows-only hook wrapper launches: the real cmd.exe parses the .cmd batch half,
// decodes the JSON command field through powershell.exe and answers in the host dialect.
import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { swarmTempDir } from "../src/temp-dir.mjs";

const PLUGIN_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WRAPPER_CMD = join(PLUGIN_ROOT, "bin", "swarm-hook.cmd");
const WRAPPER_SH = join(PLUGIN_ROOT, "bin", "swarm-hook.sh");
const FIXTURE_ROWS = JSON.parse(readFileSync(new URL("./fixtures/bang-alias-cases.json", import.meta.url), "utf8")).cases;
const winOnly = { skip: process.platform !== "win32" && "Windows-only" };

function pathWithoutNode() {
  const kept = (process.env.PATH || "").split(delimiter).filter((dir) => dir && !existsSync(join(dir, "node.exe")));
  return kept.join(delimiter);
}

function spacedInstall() {
  const root = join(swarmTempDir("hook-win-"), "my plugin root");
  mkdirSync(join(root, "bin"), { recursive: true });
  mkdirSync(join(root, "hooks"), { recursive: true });
  const bytes = readFileSync(WRAPPER_CMD, "utf8").replace(/\r?\n/g, "\r\n");
  ok(bytes.includes("\r\n"), "fixture .cmd is CRLF");
  writeFileSync(join(root, "bin", "swarm-hook.cmd"), bytes);
  copyFileSync(WRAPPER_SH, join(root, "bin", "swarm-hook.sh"));
  writeFileSync(join(root, "hooks", "leaf-guard.mjs"), "// fixture target\n");
  return join(root, "bin", "swarm-hook.cmd");
}

function runCmd(command, { input, env, cwd }) {
  const shell = process.env.ComSpec || "cmd.exe";
  return spawnSync(shell, ["/d", "/s", "/c", `"${command}"`], {
    input,
    encoding: "utf8",
    env,
    cwd,
    timeout: 20000,
  });
}

test("cmd.exe /c launches the registered hook from a spaced CRLF root with Node unavailable", winOnly, () => {
  const cmd = spacedInstall();
  const state = realpathSync(swarmTempDir("hook-win-state-"));
  const base = { ...process.env, PATH: pathWithoutNode(), SWARM_HOME: state, SWARM_LEAF: "1" };
  delete base.SWARM_LEAF_GUARD;

  const row = FIXTURE_ROWS.find((r) => r.name === "claude-git-c-escaped-double-quote-bang-alias");
  const claude = runCmd(`"${cmd}" PreToolUse deny claude hooks/leaf-guard.mjs`, {
    input: row.stdin,
    env: base,
    cwd: swarmTempDir("hook-win-cwd-"),
  });
  equal(claude.status, 0, claude.stderr);
  const parsed = JSON.parse(claude.stdout);
  equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  match(parsed.hookSpecificOutput.permissionDecisionReason, /directly/);

  const agy = runCmd(`"${cmd}" PreToolUse allow antigravity ./hooks/agy-hook.mjs ./hooks/leaf-guard.mjs`, {
    input: "{}",
    env: base,
    cwd: swarmTempDir("hook-win-cwd-"),
  });
  equal(agy.status, 0, agy.stderr);
  ok(agy.stdout.trim().length > 0, "PreToolUse must not be silent");
  equal(JSON.parse(agy.stdout).decision, "allow");
});

test("cmd.exe /c answers a guarded leaf with the Node 22 or later reason through powershell decoding", winOnly, () => {
  const cmd = spacedInstall();
  const state = realpathSync(swarmTempDir("hook-win-state-"));
  const env = {
    ...process.env,
    PATH: pathWithoutNode(),
    SWARM_HOME: state,
    SWARM_LEAF: "1",
    SWARM_LEAF_GUARD: "C:\\my guards\\check.cmd",
  };
  const r = runCmd(`"${cmd}" PreToolUse deny claude hooks/leaf-guard.mjs`, {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "cargo test" } }),
    env,
    cwd: swarmTempDir("hook-win-cwd-"),
  });
  equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  equal(out.hookSpecificOutput.permissionDecision, "deny");
  match(out.hookSpecificOutput.permissionDecisionReason, /Node 22 or later/);
  ok(out.hookSpecificOutput.permissionDecisionReason.includes(env.SWARM_LEAF_GUARD));
});
