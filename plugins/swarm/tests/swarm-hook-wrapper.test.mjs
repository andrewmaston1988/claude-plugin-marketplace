import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { equal, match, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { swarmTempDir } from "../src/temp-dir.mjs";

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const WRAPPER_SH = join(PLUGIN_ROOT, "bin", "swarm-hook.sh");
const WRAPPER_CMD = join(PLUGIN_ROOT, "bin", "swarm-hook.cmd");
const FIXTURE = new URL("./fixtures/bang-alias-cases.json", import.meta.url);
const FIXTURE_ROWS = JSON.parse(readFileSync(FIXTURE, "utf8")).cases;
const posixOnly = { skip: process.platform === "win32" && "needs a POSIX sh" };
const TOOLS = ["awk", "grep", "sed", "cat", "cut", "tr", "date", "head", "sha256sum", "shasum", "dirname", "id", "getent", "setsid"];
let toolsDir;

function noNodePath() {
  if (!toolsDir) {
    toolsDir = swarmTempDir("hook-tools-");
    for (const name of TOOLS) {
      const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
      if (!found) continue;
      try { symlinkSync(found.split("\n")[0], join(toolsDir, name)); } catch { /* already linked */ }
    }
  }
  return toolsDir;
}

function nodeShim(version, log) {
  const dir = swarmTempDir(`hook-node${version}-`);
  const lines = [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then printf 'v${version}.0.0\\n'; exit 0; fi`,
  ];
  if (log) {
    lines.push(`printf '%s\\n' "$PWD" > "${log}.cwd"`);
    lines.push(`printf 'SWARM_HOME=%s\\n' "$SWARM_HOME" > "${log}.env"`);
    lines.push(`i=0; for a in "$@"; do i=$((i+1)); printf 'ARG%s=%s\\n' "$i" "$a" >> "${log}.args"; done`);
    lines.push(`cat > "${log}.stdin"`);
    lines.push("printf 'forwarded\\n'");
    lines.push("exit 7");
  } else {
    lines.push("echo 'old node ran' >&2");
    lines.push("exit 99");
  }
  writeFileSync(join(dir, "node"), lines.join("\n") + "\n", { mode: 0o755 });
  return dir;
}

function stateRoot() {
  const dir = swarmTempDir("hook-state-");
  return realpathSync(dir);
}

function baseEnv({ path, state, extra = {} }) {
  const env = { ...process.env, PATH: path, SWARM_HOME: state };
  delete env.SWARM_LEAF;
  delete env.SWARM_LEAF_GUARD;
  return { ...env, ...extra };
}

function runWrapper(wrapper, args, { input = "", env, cwd }) {
  return spawnSync(wrapper, args, {
    input,
    encoding: "utf8",
    env,
    cwd: cwd || REPO_ROOT,
    timeout: 15000,
  });
}

function runCmdWrapper(args, opts) {
  return spawnSync("/bin/sh", [opts.cmd || WRAPPER_CMD, ...args], {
    input: opts.input || "",
    encoding: "utf8",
    env: opts.env,
    cwd: opts.cwd || REPO_ROOT,
    timeout: 15000,
  });
}

function claudeArgs() {
  return ["PreToolUse", "deny", "claude", "hooks/leaf-guard.mjs"];
}

function agyArgs(event = "PreToolUse", posture = "allow") {
  return [event, posture, "antigravity", "./hooks/agy-hook.mjs", "./hooks/leaf-guard.mjs"];
}

function copyWrapperTree(root) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, "hooks"), { recursive: true });
  copyFileSync(WRAPPER_SH, join(bin, "swarm-hook.sh"));
  chmodSync(join(bin, "swarm-hook.sh"), 0o755);
  writeFileSync(join(bin, "swarm-hook.cmd"), readFileSync(WRAPPER_CMD, "utf8").replace(/\r?\n/g, "\r\n"), { mode: 0o755 });
  writeFileSync(join(root, "hooks", "leaf-guard.mjs"), "// fixture target\n");
  return join(bin, "swarm-hook.sh");
}

function installKeyFor(root) {
  return realpathSync(root).replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

function keyFor(root) {
  return createHash("sha256").update(installKeyFor(root), "utf8").digest("hex").slice(0, 12);
}

test("sh wrapper classifies every bang-alias fixture row with Node unavailable", posixOnly, () => {
  for (const row of FIXTURE_ROWS) {
    const state = stateRoot();
    const args = row.host === "antigravity" ? agyArgs("PreToolUse", "deny") : claudeArgs();
    const r = runWrapper(WRAPPER_SH, args, {
      input: row.stdin,
      env: baseEnv({ path: noNodePath(), state, extra: { SWARM_LEAF: "1" } }),
    });
    equal(r.status, 0, `${row.name}: ${r.stderr}`);
    const out = r.stdout.trim();
    if (row.host === "antigravity") {
      ok(out.length > 0, `${row.name}: PreToolUse must not be silent`);
      const parsed = JSON.parse(out);
      ok(!("hookSpecificOutput" in parsed), `${row.name}: never Claude's dialect`);
      if (row.verdict === "deny") {
        equal(parsed.decision, "deny", row.name);
        match(parsed.reason, /directly/, row.name);
      } else {
        equal(parsed.decision, "allow", row.name);
      }
    } else if (row.verdict === "deny") {
      const parsed = JSON.parse(out);
      equal(parsed.hookSpecificOutput.permissionDecision, "deny", row.name);
      match(parsed.hookSpecificOutput.permissionDecisionReason, /directly/, row.name);
    } else {
      equal(out, "", row.name);
    }
  }
});

test("Claude deny entry follows leaf-guard's three cases with Node unavailable", posixOnly, () => {
  const state = stateRoot();
  const aliasPayload = FIXTURE_ROWS.find((row) => row.name === "claude-git-c-escaped-double-quote-bang-alias").stdin;
  const ordinary = JSON.stringify({ tool_name: "Bash", tool_input: { command: "cargo test" } });

  const nonLeaf = runWrapper(WRAPPER_SH, claudeArgs(), {
    input: aliasPayload,
    env: baseEnv({ path: noNodePath(), state }),
  });
  equal(nonLeaf.status, 0, nonLeaf.stderr);
  equal(nonLeaf.stdout, "", "non-leaf allows silently");

  const guardless = runWrapper(WRAPPER_SH, claudeArgs(), {
    input: ordinary,
    env: baseEnv({ path: noNodePath(), state, extra: { SWARM_LEAF: "1" } }),
  });
  equal(guardless.status, 0, guardless.stderr);
  equal(guardless.stdout, "", "guardless leaf allows an ordinary call");

  const alias = runWrapper(WRAPPER_SH, claudeArgs(), {
    input: aliasPayload,
    env: baseEnv({ path: noNodePath(), state, extra: { SWARM_LEAF: "1" } }),
  });
  equal(alias.status, 0, alias.stderr);
  const aliasOut = JSON.parse(alias.stdout);
  equal(aliasOut.hookSpecificOutput.permissionDecision, "deny");
  match(aliasOut.hookSpecificOutput.permissionDecisionReason, /directly/);
});

test("the missing-runtime denial reason names Node 22 or later and the guard that could not run", posixOnly, () => {
  const state = stateRoot();
  const guard = "C:\\my guards\\check.cmd";
  const payload = JSON.stringify({ tool_name: "Bash", tool_input: { command: "cargo test" } });
  for (const [label, path] of [["absent", noNodePath()], ["pre-22", `${nodeShim(20)}:${noNodePath()}`]]) {
    const claude = runWrapper(WRAPPER_SH, claudeArgs(), {
      input: payload,
      env: baseEnv({ path, state, extra: { SWARM_LEAF: "1", SWARM_LEAF_GUARD: guard } }),
    });
    equal(claude.status, 0, `${label}: ${claude.stderr}`);
    const out = JSON.parse(claude.stdout);
    equal(out.hookSpecificOutput.permissionDecision, "deny", label);
    match(out.hookSpecificOutput.permissionDecisionReason, /Node 22 or later/, label);
    ok(out.hookSpecificOutput.permissionDecisionReason.includes(guard), `${label}: names the guard`);

    const agy = runWrapper(WRAPPER_SH, agyArgs("PreToolUse", "deny"), {
      input: JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "cargo test" } } }),
      env: baseEnv({ path, state, extra: { SWARM_LEAF: "1", SWARM_LEAF_GUARD: guard } }),
    });
    equal(agy.status, 0, `${label}: ${agy.stderr}`);
    const agyOut = JSON.parse(agy.stdout);
    equal(agyOut.decision, "deny", label);
    match(agyOut.reason, /Node 22 or later/, label);
    ok(agyOut.reason.includes(guard), `${label}: names the guard`);
  }
});

test("Antigravity entries emit the adapter shape for every event with Node unavailable", posixOnly, () => {
  const state = stateRoot();
  const aliasPayload = FIXTURE_ROWS.find((row) => row.name === "antigravity-git-c-escaped-double-quote-bang-alias").stdin;
  const allow = (event, posture, input, extra) => {
    const r = runWrapper(WRAPPER_SH, agyArgs(event, posture), {
      input,
      env: baseEnv({ path: noNodePath(), state, extra }),
    });
    equal(r.status, 0, `${event}: ${r.stderr}`);
    ok(r.stdout.trim().length > 0, `${event}: stdout must not be empty`);
    const parsed = JSON.parse(r.stdout);
    ok(!("hookSpecificOutput" in parsed), `${event}: never Claude's dialect`);
    return { r, parsed };
  };

  equal(allow("PreToolUse", "allow", "{}").parsed.decision, "allow");
  equal(allow("PreToolUse", "deny", aliasPayload).parsed.decision, "allow");
  const denied = allow("PreToolUse", "deny", aliasPayload, { SWARM_LEAF: "1" });
  equal(denied.parsed.decision, "deny");
  match(denied.parsed.reason, /directly/);
  const post = allow("PostToolUse", "allow", "{}");
  equal(JSON.stringify(post.parsed), "{}");
  equal(post.r.stderr.trim().split("\n").length, 1);
  match(post.r.stderr, /Node 22/);
  const session = allow("SessionStart", "allow", "{}");
  equal(JSON.stringify(session.parsed), "{}");
  equal(session.r.stderr.trim().split("\n").length, 1);
  match(session.r.stderr, /Node 22/);
  const stop = allow("Stop", "allow", "{}");
  equal(stop.parsed.decision, "allow");
  equal(stop.r.stderr.trim().split("\n").length, 1);
  match(stop.r.stderr, /Node 22/);
});

test("a non-enforcement Claude entry prints one stderr line naming Node 22 or later and exits 0", posixOnly, () => {
  const state = stateRoot();
  const r = runWrapper(WRAPPER_SH, ["SessionStart", "allow", "claude", "hooks/ultraswarm.mjs"], {
    input: "{}",
    env: baseEnv({ path: noNodePath(), state }),
  });
  equal(r.status, 0, r.stderr);
  equal(r.stdout, "");
  equal(r.stderr.trim().split("\n").length, 1);
  match(r.stderr, /Node 22/);
});

test("a Node 22+ shim forwards to node <plugin-root>/<target> byte-for-byte", posixOnly, () => {
  const state = stateRoot();
  const log = join(swarmTempDir("hook-node-log-"), "run");
  const path = `${nodeShim(22, log)}:${noNodePath()}`;

  const r = runWrapper(WRAPPER_SH, ["PreToolUse", "allow", "claude", "hooks/prune-nudge.mjs"], {
    input: "stdin-payload\n",
    env: baseEnv({ path, state }),
  });
  equal(r.status, 7, r.stderr);
  equal(r.stdout, "forwarded\n");
  equal(readFileSync(`${log}.stdin`, "utf8"), "stdin-payload\n");
  equal(readFileSync(`${log}.cwd`, "utf8").trim(), PLUGIN_ROOT);
  equal(readFileSync(`${log}.env`, "utf8").trim(), `SWARM_HOME=${state}`);
  match(readFileSync(`${log}.args`, "utf8"), new RegExp(`ARG1=${join(PLUGIN_ROOT, "hooks", "prune-nudge.mjs").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`));

  const agyLog = join(swarmTempDir("hook-node-log-"), "agy");
  const agy = runWrapper(WRAPPER_SH, agyArgs("PreToolUse", "allow"), {
    input: "{}",
    env: baseEnv({ path: `${nodeShim(22, agyLog)}:${noNodePath()}`, state }),
  });
  equal(agy.status, 7, agy.stderr);
  const args = readFileSync(`${agyLog}.args`, "utf8");
  ok(args.includes(`ARG1=${join(PLUGIN_ROOT, "hooks", "agy-hook.mjs")}\n`), args);
  ok(args.includes("ARG2=./hooks/leaf-guard.mjs\n"), args);
});

test("the wrapper resolves its plugin root from a spaced install and an outside cwd", posixOnly, () => {
  const root = join(swarmTempDir("hook-spaced-"), "my plugin root");
  const wrapper = copyWrapperTree(root);
  const state = stateRoot();
  const outside = swarmTempDir("hook-cwd-");
  const log = join(swarmTempDir("hook-node-log-"), "run");
  const fwd = runWrapper(wrapper, claudeArgs(), {
    input: "{}",
    cwd: outside,
    env: baseEnv({ path: `${nodeShim(22, log)}:${noNodePath()}`, state }),
  });
  equal(fwd.status, 7, fwd.stderr);
  equal(readFileSync(`${log}.cwd`, "utf8").trim(), root);
  ok(readFileSync(`${log}.args`, "utf8").includes(`ARG1=${join(root, "hooks", "leaf-guard.mjs")}\n`));

  const aliasPayload = FIXTURE_ROWS.find((row) => row.name === "claude-git-c-escaped-double-quote-bang-alias").stdin;
  const fallback = runWrapper(wrapper, claudeArgs(), {
    input: aliasPayload,
    cwd: outside,
    env: baseEnv({ path: noNodePath(), state, extra: { SWARM_LEAF: "1" } }),
  });
  equal(fallback.status, 0, fallback.stderr);
  equal(JSON.parse(fallback.stdout).hookSpecificOutput.permissionDecision, "deny");
});

test("the wrapper execs bin/swarm or <state-root>/bin/<key>/swarm with --plugin-root and --state-dir", posixOnly, () => {
  const root = join(swarmTempDir("hook-bin-"), "plugin root");
  const wrapper = copyWrapperTree(root);
  const state = stateRoot();
  const log = join(swarmTempDir("hook-bin-log-"), "args");
  const script = (label) => [
    "#!/bin/sh",
    `printf '${label}\\n'`,
    `printf '%s\\n' "$@" > "${log}"`,
    "exit 3",
    "",
  ].join("\n");
  const binPath = join(root, "bin", "swarm");
  writeFileSync(binPath, script("plugin-binary"), { mode: 0o755 });
  const args = claudeArgs();
  const expected = ["hook", "--event", "PreToolUse", "--host", "claude", "--on-missing-node", "deny", "--plugin-root", root, "--state-dir", state, "hooks/leaf-guard.mjs"];

  const pluginRun = runWrapper(wrapper, args, {
    input: "{}",
    env: baseEnv({ path: noNodePath(), state }),
  });
  equal(pluginRun.status, 3, pluginRun.stderr);
  equal(pluginRun.stdout, "plugin-binary\n");
  equal(readFileSync(log, "utf8").trim().split("\n").join("|"), expected.join("|"));

  const fallbackBin = join(state, "bin", keyFor(root), "swarm");
  mkdirSync(join(state, "bin", keyFor(root)), { recursive: true });
  writeFileSync(fallbackBin, script("state-root-binary"), { mode: 0o755 });
  const pluginStillWins = runWrapper(wrapper, args, {
    input: "{}",
    env: baseEnv({ path: noNodePath(), state }),
  });
  equal(pluginStillWins.stdout, "plugin-binary\n");

  rmSync(binPath);
  const stateRun = runWrapper(wrapper, args, {
    input: "{}",
    env: baseEnv({ path: noNodePath(), state }),
  });
  equal(stateRun.status, 3, stateRun.stderr);
  equal(stateRun.stdout, "state-root-binary\n");
  equal(readFileSync(log, "utf8").trim().split("\n").join("|"), expected.join("|"));
});

test("a CRLF .cmd checkout hands off to swarm-hook.sh through sh with Node unavailable", posixOnly, () => {
  const root = join(swarmTempDir("hook-crlf-"), "plugin root");
  copyWrapperTree(root);
  const state = stateRoot();
  const cmdPath = join(root, "bin", "swarm-hook.cmd");
  const raw = readFileSync(WRAPPER_CMD, "utf8").replace(/\r?\n/g, "\r\n");
  ok(raw.includes("\r\n"), "test fixture must be CRLF");
  writeFileSync(cmdPath, raw, { mode: 0o755 });
  const row = FIXTURE_ROWS.find((r) => r.name === "claude-git-c-escaped-double-quote-bang-alias");
  const r = runCmdWrapper(claudeArgs(), {
    cmd: cmdPath,
    input: row.stdin,
    cwd: swarmTempDir("hook-cwd-"),
    env: baseEnv({ path: noNodePath(), state, extra: { SWARM_LEAF: "1" } }),
  });
  equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  match(parsed.hookSpecificOutput.permissionDecisionReason, /directly/);
});

test("the default run collects each wrapper test file once and the swarm suite collects none", () => {
  const files = [
    "plugins/swarm/tests/swarm-hook-wrapper.test.mjs",
    "plugins/swarm/tests/swarm-hook-wrapper.win.test.mjs",
    "plugins/swarm/tests/cli-launcher.test.mjs",
  ];
  const list = (args) => {
    const r = spawnSync(process.execPath, ["scripts/test.mjs", ...args], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 60000,
    });
    equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    return r.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => line.trim().split(/\s+/).slice(0, 2))
      .map(([suite, path]) => ({ suite, path }));
  };
  const all = list(["--all", "--list"]);
  const swarm = list(["--suite", "swarm", "--list"]);
  for (const file of files) {
    const inAll = all.filter((entry) => entry.path === file);
    equal(inAll.length, 1, `${file} collected once in the default run`);
    equal(inAll[0].suite, "swarm-rust-wrapper", `${file} owned by the wrapper suite`);
    equal(swarm.filter((entry) => entry.path === file).length, 0, `${file} excluded from the swarm suite`);
  }
});

test("both POSIX-executed wrappers are committed 100755, the .cmd is CRLF and the .sh is LF", () => {
  const r = spawnSync("git", ["ls-files", "-s", "plugins/swarm/bin/swarm-hook.cmd", "plugins/swarm/bin/swarm-hook.sh"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  equal(r.status, 0, r.stderr);
  const lines = r.stdout.trim().split("\n").filter(Boolean).sort();
  equal(lines.length, 2, r.stdout);
  for (const line of lines) ok(line.startsWith("100755 "), line);
  ok(readFileSync(WRAPPER_CMD, "utf8").includes("\r\n"), ".cmd checkout is CRLF");
  ok(!readFileSync(WRAPPER_SH, "utf8").includes("\r\n"), ".sh is LF");
});
