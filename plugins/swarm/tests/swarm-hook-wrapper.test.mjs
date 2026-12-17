import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { swarmTempDir } from "../src/temp-dir.mjs";

const bin = fileURLToPath(new URL("../bin/", import.meta.url));
const posixOnly = { skip: process.platform === "win32" && "needs a POSIX sh" };

function install(t) {
  const tmp = realpathSync(swarmTempDir("hook-wrapper-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'plugin "root" & space');
  const state = join(tmp, "state root");
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(join(bin, "swarm-hook.sh"), join(root, "bin", "swarm-hook.sh"));
  mkdirSync(join(root, "hooks"));
  writeFileSync(join(root, "hooks", "fixture.mjs"), 'console.log("legacy target ran");\n');
  const cmd = readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(join(root, "bin", "swarm-hook.cmd"), cmd, { mode: 0o755 });
  const env = { ...process.env, SWARM_HOME: "../state root", SWARM_LEAF: "0" };

  function run(entry, args, extra = {}) {
    const wrapper = join(root, "bin", entry);
    const [command, argv] = entry.endsWith(".cmd") ? ["/bin/sh", [wrapper, ...args]] : [wrapper, args];
    return spawnSync(command, argv, {
      cwd: tmp,
      env: { ...env, ...extra },
      input: "hook payload\n",
      encoding: "utf8",
      timeout: 10000,
    });
  }

  return { root, state, run };
}

test("POSIX wrapper reports every missing launcher outcome", posixOnly, (t) => {
  const { root, run } = install(t);
  const message = `swarm: native binary missing at ${root}/bin/swarm — reinstall the plugin or rerun its fetch`;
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
  for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
    for (const [event, posture, host, leaf, stdout, stderr] of rows) {
      const result = run(entry, [event, posture, host, "hooks/fixture.mjs"], { SWARM_LEAF: leaf });
      const label = [entry, event, posture, host, leaf].join(" ");
      equal(result.status, 0, result.stderr || result.error?.message);
      if (stdout === null) equal(result.stdout, "", label);
      else deepEqual(JSON.parse(result.stdout || "null"), stdout, label);
      equal(result.stderr, stderr ? `${stderr}\n` : "", label);
    }
  }
});

test("POSIX wrapper execs either published launcher with full argv", posixOnly, (t) => {
  const { root, state, run } = install(t);
  const key = createHash("sha256").update(root).digest("hex").slice(0, 12);
  const primary = join(root, "bin", "swarm");
  const publishedDir = join(state, "bin", key);
  mkdirSync(publishedDir, { recursive: true });
  const published = join(publishedDir, "swarm");
  const launcher = [
    "#!/bin/sh",
    'printf "%s\\n" "$0" "$SWARM_HOME" "$@"',
    'IFS= read -r payload && printf "%s\\n" "$payload"',
    "exit 3",
    "",
  ].join("\n");
  writeFileSync(primary, launcher, { mode: 0o755 });
  writeFileSync(published, launcher, { mode: 0o755 });

  const tail = ["./hooks/fixture.mjs", "first", "second argument"];
  const args = ["PreToolUse", "deny", "claude", ...tail];
  for (const path of [primary, published]) {
    const hot = path === primary;
    const expected = hot
      ? ["hook", "--event", args[0], "--host", args[2], "--on-missing-node", args[1],
        "--plugin-root", `${root}/bin/..`, ...tail, "hook payload", ""]
      : ["hook", "--event", args[0], "--host", args[2], "--on-missing-node", args[1],
        "--plugin-root", root, "--state-dir", state, ...tail, "hook payload", ""];
    const forwardedHome = hot ? "../state root" : state;
    for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
      const result = run(entry, args);
      equal(result.status, 3, result.stderr || result.error?.message);
      equal(result.stdout, [path, forwardedHome, ...expected].join("\n"));
      equal(result.stderr, "");
    }
    if (path === primary) rmSync(primary);
  }
});

const SH_TOOLS = ["tr", "sed", "awk", "sha256sum", "shasum", "getent", "id", "cut"];

function findOnPath(name) {
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* keep looking */ }
  }
  return "";
}

test("POSIX wrapper hot path spawns no helper process when bin/swarm exists", posixOnly, (t) => {
  const tmp = realpathSync(swarmTempDir("hook-hot-path-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, "plugin root");
  const wrapperBin = join(root, "bin");
  mkdirSync(wrapperBin, { recursive: true });
  mkdirSync(join(root, "hooks"));
  writeFileSync(join(root, "hooks", "fixture.mjs"), 'console.log("legacy target ran");\n');
  copyFileSync(join(bin, "swarm-hook.sh"), join(wrapperBin, "swarm-hook.sh"));
  const cmd = readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(join(wrapperBin, "swarm-hook.cmd"), cmd, { mode: 0o755 });
  // Fake launcher: reports its argv and the SWARM_HOME it inherited.
  writeFileSync(join(wrapperBin, "swarm"), [
    "#!/bin/sh",
    'printf "SWARM_HOME=%s\\n" "${SWARM_HOME-<unset>}"',
    'for arg in "$@"; do printf "arg=%s\\n" "$arg"; done',
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });

  // PATH shims record every helper process the wrapper starts.
  const shimDir = join(tmp, "shims");
  mkdirSync(shimDir);
  const spawnLog = join(tmp, "spawns.log");
  writeFileSync(spawnLog, "");
  for (const tool of SH_TOOLS) {
    const real = findOnPath(tool);
    writeFileSync(
      join(shimDir, tool),
      `#!/bin/sh\nprintf '%s\\n' '${tool}' >> "$SWARM_SPAWN_LOG"\n` +
        (real ? `exec '${real}' "$@"\n` : "exit 127\n"),
      { mode: 0o755 },
    );
  }
  const env = {
    ...process.env,
    PATH: `${shimDir}${delimiter}${process.env.PATH}`,
    SWARM_SPAWN_LOG: spawnLog,
    SWARM_LEAF: "0",
  };
  delete env.SWARM_HOME;
  // Prove the shims intercept a real helper spawn before trusting an empty log.
  spawnSync("/bin/sh", ["-c", "printf x | tr x y"], { env, encoding: "utf8" });
  ok(readFileSync(spawnLog, "utf8").includes("tr"), "PATH shim intercepts tr");
  writeFileSync(spawnLog, "");

  const args = ["PreToolUse", "deny", "claude", "hooks/fixture.mjs", "first", "second argument"];
  const expected = [
    "--event", args[0], "--host", args[2], "--on-missing-node", args[1],
    "--plugin-root", `${wrapperBin}/..`, ...args.slice(3),
  ];
  for (const entry of ["swarm-hook.sh", "swarm-hook.cmd"]) {
    const wrapper = join(wrapperBin, entry);
    const [command, argv] = entry.endsWith(".cmd")
      ? ["/bin/sh", [wrapper, ...args]]
      : [wrapper, args];
    const result = spawnSync(command, argv, { cwd: tmp, env, encoding: "utf8", timeout: 10000 });
    equal(result.status, 0, result.stderr || result.error?.message);
    equal(readFileSync(spawnLog, "utf8"), "", `${entry}: no helper process on the hot path`);
    const lines = result.stdout.trimEnd().split("\n");
    equal(lines[0], "SWARM_HOME=<unset>", `${entry}: wrapper neither computes nor exports SWARM_HOME`);
    deepEqual(
      lines.slice(1).map((line) => line.replace(/^arg=/, "")),
      ["hook", ...expected],
      `${entry}: launcher argv`,
    );
  }
});

function installHopTree(t, { withLauncher }) {
  const tmp = realpathSync(swarmTempDir("hook-cmd-hop-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = join(tmp, "plugin root");
  const wrapperBin = join(root, "bin");
  mkdirSync(wrapperBin, { recursive: true });
  const cmd = readFileSync(join(bin, "swarm-hook.cmd"), "utf8").replace(/\r?\n/g, "\r\n");
  writeFileSync(join(wrapperBin, "swarm-hook.cmd"), cmd, { mode: 0o755 });
  const hopLog = join(tmp, "hop.log");
  writeFileSync(hopLog, "");
  writeFileSync(join(wrapperBin, "swarm-hook.sh"), [
    "#!/bin/sh",
    'printf "hop\\n" >> "$SWARM_HOP_LOG"',
    "exit 1",
    "",
  ].join("\n"), { mode: 0o755 });
  if (withLauncher) {
    writeFileSync(join(wrapperBin, "swarm"), [
      "#!/bin/sh",
      'printf "SWARM_HOME=%s\\n" "${SWARM_HOME-<unset>}"',
      'for arg in "$@"; do printf "arg=%s\\n" "$arg"; done',
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
  }
  const env = {
    ...process.env,
    SWARM_HOP_LOG: hopLog,
    SWARM_LEAF: "0",
  };
  delete env.SWARM_HOME;
  function run() {
    return spawnSync("/bin/sh", [
      join(wrapperBin, "swarm-hook.cmd"),
      "Stop", "allow", "claude", "hooks/prune-nudge.mjs", "extra", "quoted arg",
    ], { cwd: tmp, env, encoding: "utf8", timeout: 10000 });
  }
  return { wrapperBin, hopLog, run };
}

test("POSIX .cmd wrapper execs bin/swarm without hopping through swarm-hook.sh", posixOnly, (t) => {
  const { wrapperBin, hopLog, run } = installHopTree(t, { withLauncher: true });
  const result = run();
  equal(result.status, 0, result.stderr || result.error?.message);
  equal(readFileSync(hopLog, "utf8"), "", "hot path never starts swarm-hook.sh");
  const lines = result.stdout.trimEnd().split("\n");
  equal(lines[0], "SWARM_HOME=<unset>");
  deepEqual(
    lines.slice(1).map((line) => line.replace(/^arg=/, "")),
    [
      "hook", "--event", "Stop", "--host", "claude", "--on-missing-node", "allow",
      "--plugin-root", `${wrapperBin}/..`,
      "hooks/prune-nudge.mjs", "extra", "quoted arg",
    ],
  );
});

test("POSIX .cmd wrapper keeps the swarm-hook.sh fallback when bin/swarm is absent", posixOnly, (t) => {
  const { hopLog, run } = installHopTree(t, { withLauncher: false });
  const result = run();
  equal(result.status, 1, result.stderr || result.error?.message);
  equal(readFileSync(hopLog, "utf8"), "hop\n", "slow path reaches swarm-hook.sh");
});

test("swarm hook wrappers retain executable git modes and their checkout line endings", () => {
  const result = spawnSync("git", ["ls-files", "-s", "swarm-hook.cmd", "swarm-hook.sh"], {
    cwd: bin,
    encoding: "utf8",
  });
  equal(result.status, 0, result.stderr);
  deepEqual(result.stdout.trim().split("\n").map((line) => line.split(" ")[0]), ["100755", "100755"]);
  ok(readFileSync(join(bin, "swarm-hook.cmd"), "utf8").includes("\r\n"));
  ok(!readFileSync(join(bin, "swarm-hook.sh"), "utf8").includes("\r\n"));
});
