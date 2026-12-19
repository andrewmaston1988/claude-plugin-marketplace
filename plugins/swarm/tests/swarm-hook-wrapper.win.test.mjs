import "./helpers/isolate-home.mjs";
import { test } from "node:test";
import { deepEqual, equal, ok } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { swarmTempDir } from "./helpers/isolate-home.mjs";

const winOnly = { skip: process.platform !== "win32" && "needs cmd.exe" };

function install(t) {
  const cwd = realpathSync.native(swarmTempDir("hook-win-"));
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

// A real powershell.exe shim: a tiny Rust program that appends its argv to the
// log named by SWARM_SPAWN_LOG and fails, so a wrapper that starts PowerShell on
// the hot path leaves a record in the spawn log itself.
function compilePowershellShim(dir) {
  const source = join(dir, "powershell-shim.rs");
  const exe = join(dir, "powershell.exe");
  writeFileSync(source, `use std::io::Write;
fn main() {
    if let Ok(path) = std::env::var("SWARM_SPAWN_LOG") {
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
            let args: Vec<String> = std::env::args().skip(1).collect();
            let _ = writeln!(file, "powershell.exe {}", args.join(" "));
        }
    }
    std::process::exit(1);
}
`);
  const rustc = process.env.RUSTC || "rustc";
  // isolate-home points USERPROFILE at a throwaway dir; rustup locates its
  // toolchains through RUSTUP_HOME (defaulting to %USERPROFILE%\.rustup).
  const home = `${process.env.HOMEDRIVE || ""}${process.env.HOMEPATH || ""}`;
  const rustupHome = process.env.RUSTUP_HOME || (home && join(home, ".rustup"));
  const env = rustupHome && existsSync(rustupHome) ? { ...process.env, RUSTUP_HOME: rustupHome } : process.env;
  const compiled = spawnSync(rustc, ["--edition=2021", "-o", exe, source], { encoding: "utf8", timeout: 60000, env });
  equal(compiled.status, 0, `compile powershell.exe shim: ${compiled.stderr || compiled.error?.message}`);
  return exe;
}

test("cmd wrapper hot path spawns no powershell when bin/swarm.exe exists", winOnly, (t) => {
  const cwd = realpathSync.native(swarmTempDir("hook-win-hot-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "plugin root");
  mkdirSync(join(root, "bin"), { recursive: true });
  const cmd = join(root, "bin", "swarm-hook.cmd");
  const bytes = readFileSync(new URL("../bin/swarm-hook.cmd", import.meta.url), "utf8");
  writeFileSync(cmd, bytes.replace(/\r?\n/g, "\r\n"));
  // Fake launcher: the copied node.exe runs the "hook" fixture from the caller's cwd.
  copyFileSync(process.execPath, join(root, "bin", "swarm.exe"));
  writeFileSync(join(cwd, "hook"), `
    const fs = require("node:fs");
    console.log(JSON.stringify({
      state: process.env.SWARM_HOME ?? null,
      argv: process.argv.slice(2),
      input: fs.readFileSync(0, "utf8"),
    }));
  `);

  const shimDir = join(cwd, "shims");
  mkdirSync(shimDir);
  const shim = compilePowershellShim(shimDir);
  const spawnLog = join(cwd, "spawns.log");
  writeFileSync(spawnLog, "");
  const env = {
    ...process.env,
    PATH: `${shimDir};${process.env.PATH}`,
    SWARM_SPAWN_LOG: spawnLog,
    SWARM_LEAF: "0",
  };
  delete env.SWARM_HOME;
  // Prove the shim logs a real spawn before trusting an empty log.
  spawnSync(shim, ["-probe"], { env, encoding: "utf8" });
  ok(readFileSync(spawnLog, "utf8").includes("powershell.exe"), "shim logs its own spawn");
  writeFileSync(spawnLog, "");

  const args = ["PreToolUse", "deny", "claude", "hooks/fixture.mjs", "first", "second argument"];
  const shell = process.env.ComSpec || "cmd.exe";
  const command = `"${cmd}" ${args.map((arg) => `"${arg}"`).join(" ")}`;
  const result = spawnSync(shell, ["/d", "/s", "/c", `"${command}"`], {
    windowsVerbatimArguments: true,
    env,
    input: "hook payload\n",
    encoding: "utf8",
    cwd,
    timeout: 20000,
  });
  equal(result.status, 0, result.stderr || result.error?.message);
  equal(readFileSync(spawnLog, "utf8"), "", "cmd hot path spawns no powershell");
  deepEqual(JSON.parse(result.stdout), {
    state: null,
    argv: ["--event", args[0], "--host", args[2], "--on-missing-binary", args[1],
      "--plugin-root", `${root}\\bin\\..`, ...args.slice(3)],
    input: "hook payload\n",
  });
});

// The missing-launcher path resolves the state root, finds no launcher and claims admission in
// Slow path with no launcher spends one PowerShell launch (resolve + admission + missing JSON).
// A shim that always fails makes the launch visible while leaving the wrapper on that path.
test("cmd wrapper spends one powershell launch when no launcher exists", winOnly, (t) => {
  const cwd = realpathSync.native(swarmTempDir("hook-win-missing-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "plugin root");
  mkdirSync(join(root, "bin"), { recursive: true });
  const cmd = join(root, "bin", "swarm-hook.cmd");
  writeFileSync(cmd, readFileSync(new URL("../bin/swarm-hook.cmd", import.meta.url), "utf8").replace(/\r?\n/g, "\r\n"));

  const shimDir = join(cwd, "shims");
  mkdirSync(shimDir);
  compilePowershellShim(shimDir);
  const spawnLog = join(cwd, "spawns.log");
  writeFileSync(spawnLog, "");
  const env = { ...process.env, PATH: `${shimDir};${process.env.PATH}`, SWARM_SPAWN_LOG: spawnLog, SWARM_LEAF: "0" };
  delete env.SWARM_HOME;

  const shell = process.env.ComSpec || "cmd.exe";
  const args = ["PreToolUse", "deny", "claude", "hooks/fixture.mjs"];
  const command = `"${cmd}" ${args.map((arg) => `"${arg}"`).join(" ")}`;
  spawnSync(shell, ["/d", "/s", "/c", `"${command}"`], {
    windowsVerbatimArguments: true, env, input: "hook payload\n", encoding: "utf8", cwd, timeout: 20000,
  });
  equal(readFileSync(spawnLog, "utf8").trim().split(/\r?\n/).filter(Boolean).length, 1, readFileSync(spawnLog, "utf8"));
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
    const hot = executable === primary;
    const result = run(args);
    equal(result.status, 3, result.stderr || result.error?.message);
    deepEqual(JSON.parse(result.stdout), {
      executable,
      state: hot ? "../state root" : state,
      argv: hot
        ? ["--event", args[0], "--host", args[2], "--on-missing-binary", args[1],
          "--plugin-root", `${root}\\bin\\..`, ...tail]
        : ["--event", args[0], "--host", args[2], "--on-missing-binary", args[1],
          "--plugin-root", root, "--state-dir", state, ...tail],
      input: "hook payload\n",
    });
    equal(result.stderr, "");
    if (executable === primary) rmSync(primary);
  }
});

// The batch resolver is the Windows half of the one state-root rule. Drive the
// wrapper's own PowerShell section directly: a root-relative (`\state`,
// `/mnt/c/state`) or drive-relative (`C:sw`) value must be anchored beneath the
// plugin root identically from every working directory, never resolved against
// the caller's current drive.
test("the batch resolver anchors root-relative and drive-relative SWARM_HOME beneath the plugin root", winOnly, (t) => {
  const cwd = realpathSync.native(swarmTempDir("hook-win-resolve-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "plugin root");
  mkdirSync(join(root, "bin"), { recursive: true });
  const source = readFileSync(new URL("../bin/swarm-hook.cmd", import.meta.url), "utf8").replace(/\r?\n/g, "\r\n");
  const section = source.split(/:SWARM_POWERSHELL\r\n/)[1].split(/\r\nCMDBLOCK/)[0];
  const scriptPath = join(cwd, "resolve.ps1");
  writeFileSync(scriptPath, section);
  const expectedRoot = root.replaceAll("\\", "/");
  const dirs = [...new Set([
    cwd,
    root,
    `${process.env.SystemDrive || "C:"}\\`,
    ...["D:\\", "E:\\"].filter((drive) => existsSync(drive)),
  ])];
  const resolve = (value, dir) => {
    const r = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "resolve",
    ], { cwd: dir, encoding: "utf8", env: { ...process.env, SWARM_HOOK_PLUGIN_ROOT: root, SWARM_HOME: value } });
    equal(r.status, 0, r.stderr || `resolve ${value} from ${dir}`);
    const [verdict, stateRoot] = r.stdout.trim().split("|");
    equal(verdict, "-", "no launcher is published in this fixture");
    return stateRoot;
  };
  for (const [value, expected] of [
    ["\\state", `${expectedRoot}/state`],
    ["/mnt/c/state", `${expectedRoot}/mnt/c/state`],
    ["C:sw", `${expectedRoot}/sw`],
  ]) {
    for (const dir of dirs) equal(resolve(value, dir), expected, `${value} from ${dir}`);
  }
  for (const dir of dirs) {
    const control = resolve("X:/state", dir);
    ok(/^X:\/state$/.test(control), `a drive-qualified control stays absolute: ${control}`);
  }
});
