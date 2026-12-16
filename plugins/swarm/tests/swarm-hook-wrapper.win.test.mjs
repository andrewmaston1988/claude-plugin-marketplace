import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { swarmTempDir } from "../src/temp-dir.mjs";

const winOnly = { skip: process.platform !== "win32" && "needs cmd.exe" };

function install(t) {
  const cwd = realpathSync(swarmTempDir("hook-win-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "my plugin & root");
  const state = join(cwd, "state root").replaceAll("\\", "/");
  const cmd = join(root, "bin", "swarm-hook.cmd");
  mkdirSync(join(root, "bin"), { recursive: true });
  const bytes = readFileSync(new URL("../bin/swarm-hook.cmd", import.meta.url), "utf8");
  writeFileSync(cmd, bytes.replace(/\r?\n/g, "\r\n"));

  function run(args, leaf = "0") {
    const shell = process.env.ComSpec || "cmd.exe";
    const command = `"${cmd}" ${args.map((arg) => `"${arg}"`).join(" ")}`;
    return spawnSync(shell, ["/d", "/s", "/c", `"${command}"`], {
      windowsVerbatimArguments: true,
      env: { ...process.env, SWARM_HOME: "../state root", SWARM_LEAF: leaf },
      input: "hook payload\n",
      encoding: "utf8",
      cwd,
      timeout: 20000,
    });
  }

  return { cwd, root, state, run };
}

test("cmd wrapper reports every missing launcher outcome", winOnly, (t) => {
  const { root, run } = install(t);
  const message = `swarm: native binary missing at ${join(root, "bin", "swarm.exe")} — reinstall the plugin or rerun its fetch`;
  const rows = [
    ["SessionStart", "deny", "claude", "1", { systemMessage: message }, ""],
    ["PostToolUse", "deny", "claude", "1", { hookSpecificOutput: {
      hookEventName: "PostToolUse", permissionDecision: "deny", permissionDecisionReason: message,
    } }, ""],
    ["PreToolUse", "deny", "antigravity", "1", { decision: "deny", reason: message }, ""],
    ["PreToolUse", "allow", "claude", "1", null, message],
    ["PreToolUse", "deny", "claude", "0", null, message],
    ["PreToolUse", "deny", "antigravity", "0", { decision: "allow" }, message],
    ["Stop", "allow", "antigravity", "1", { decision: "allow" }, message],
    ["SessionStart", "allow", "antigravity", "0", {}, message],
    ["PostToolUse", "allow", "antigravity", "0", {}, message],
  ];
  for (const [event, posture, host, leaf, stdout, stderr] of rows) {
    const result = run([event, posture, host, "hooks/fixture.mjs"], leaf);
    const label = [event, posture, host, leaf].join(" ");
    equal(result.status, 0, result.stderr || result.error?.message);
    if (stdout === null) equal(result.stdout, "", label);
    else deepEqual(JSON.parse(result.stdout || "null"), stdout, label);
    equal(result.stderr.replaceAll("\r\n", "\n"), stderr ? `${stderr}\n` : "", label);
  }
});

test("cmd wrapper launches either published executable with full argv", winOnly, (t) => {
  const { cwd, root, state, run } = install(t);
  const key = createHash("sha256").update(root.replaceAll("\\", "/").replace(/[A-Z]/g, (c) => c.toLowerCase()))
    .digest("hex").slice(0, 12);
  const primary = join(root, "bin", "swarm.exe");
  const publishedDir = join(state, "bin", key);
  const published = join(publishedDir, "swarm.exe");
  mkdirSync(publishedDir, { recursive: true });
  // The copied executable runs the extensionless "hook" fixture from the caller's cwd.
  copyFileSync(process.execPath, primary);
  copyFileSync(process.execPath, published);
  writeFileSync(join(cwd, "hook"), `
    const fs = require("node:fs");
    console.log(JSON.stringify({
      executable: process.execPath,
      state: process.env.SWARM_HOME,
      argv: process.argv.slice(2),
      input: fs.readFileSync(0, "utf8"),
    }));
    process.exitCode = 3;
  `);

  const tail = ["./hooks/fixture.mjs", "first", "second argument"];
  const args = ["PreToolUse", "deny", "claude", ...tail];
  for (const executable of [primary, published]) {
    const result = run(args);
    equal(result.status, 3, result.stderr || result.error?.message);
    deepEqual(JSON.parse(result.stdout), {
      executable,
      state,
      argv: ["--event", args[0], "--host", args[2], "--on-missing-node", args[1],
        "--plugin-root", root, "--state-dir", state, ...tail],
      input: "hook payload\n",
    });
    equal(result.stderr, "");
    if (executable === primary) rmSync(primary);
  }
});
