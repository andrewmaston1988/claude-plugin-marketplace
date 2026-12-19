// Shared black-box CLI harness for Stage 4A/4B/4C Rust↔Node parity suites.
// Enforces zero imports from ../src/, ../scripts/, or ../hooks/ so every parity
// test exercises both the Rust binary (SWARM_CLI_BIN=auto) and Node baseline
// (SWARM_CLI_BIN=node or unset) identically.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_ROOT, rustBinary } from "./rust-bin.mjs";

const NODE_CLI = join(PLUGIN_ROOT, "scripts", "swarm.mjs");
export const USE_RUST = Boolean(process.env.SWARM_CLI_BIN && process.env.SWARM_CLI_BIN !== "node");

export function runCli(args, { cwd, state, extraEnv = {} }) {
  const env = { ...process.env, SWARM_HOME: state, SWARM_IMPL_TRACE: "1", ...extraEnv };
  if (USE_RUST) {
    return spawnSync(
      rustBinary(),
      ["--plugin-root", PLUGIN_ROOT, "--state-dir", state, ...args],
      { cwd, env, encoding: "utf8", windowsHide: true },
    );
  }
  return spawnSync(process.execPath, [NODE_CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
}

export function makeParityFixture({ prefix = "swarm-parity-", commit = false } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const repo = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  git("init", "-q");
  if (commit) {
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    writeFileSync(join(repo, "README.md"), "hello\n");
    git("add", ".");
    git("commit", "-q", "-m", "init");
  }
  writeFileSync(
    join(state, "config.json"),
    JSON.stringify({
      allowedRoots: [repo.replace(/\\/g, "/")],
      providers: { claude: { enabled: true }, ollama: { enabled: false } },
    }),
  );
  return { root, repo, state, git };
}
