import "./helpers/isolate-home.mjs";
// Black-box process-level parity test for Stage 4B (`swarm run --confirm`).
// Imports zero plugin internals (../src, ../scripts, ../hooks) so the exact same
// assertions run against Rust (SWARM_CLI_BIN=auto) and Node (SWARM_CLI_BIN=node).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_ROOT, rustBinary } from "./helpers/rust-bin.mjs";

const NODE_CLI = join(PLUGIN_ROOT, "scripts", "swarm.mjs");
const USE_RUST = Boolean(process.env.SWARM_CLI_BIN && process.env.SWARM_CLI_BIN !== "node");

function runCli(args, { cwd, state, extraEnv = {} }) {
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

function makeFixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-rust-run-")));
  const repo = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  const git = spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" });
  assert.equal(git.status, 0, git.stderr);
  writeFileSync(
    join(state, "config.json"),
    JSON.stringify({
      allowedRoots: [repo.replace(/\\/g, "/")],
      providers: { claude: { enabled: true }, ollama: { enabled: false } },
    }),
  );
  return { root, repo, state };
}

test("swarm run --confirm executes compute/when/aggregate graph, writes results tree, and resumes cleanly", () => {
  const { root, repo, state } = makeFixture();
  try {
    const resultsDir = join(root, "run-out");
    const manifest = join(repo, "graph.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        goal: "Stage 4B parity run",
        resultsDir,
        tasks: [
          { id: "a", compute: "1 == 1" },
          { id: "b", after: ["a"], when: { from: "a", expr: "value == true" }, compute: "2 == 2" },
          { id: "c", after: ["a"], when: { from: "a", expr: "value == false" }, compute: "1 == 1" },
        ],
      }),
    );

    const preview = runCli(["run", manifest], { cwd: repo, state });
    assert.equal(preview.status, 0, `preview failed:\n${preview.stdout}\n${preview.stderr}`);
    const m = preview.stdout.match(/--confirm ([0-9a-f]{12,})/);
    assert.ok(m, `missing confirm token:\n${preview.stdout}`);
    const token = m[1];

    const first = runCli(["run", manifest, "--confirm", token], { cwd: repo, state });
    assert.equal(first.status, 0, `run failed:\n${first.stdout}\n${first.stderr}`);
    if (USE_RUST) {
      assert.match(first.stderr, /swarm-impl: rust run:dispatch/);
    } else {
      assert.doesNotMatch(first.stderr, /swarm-impl: rust/);
    }

    assert.ok(existsSync(join(resultsDir, "manifest.json")), "manifest.json must exist");
    assert.ok(existsSync(join(resultsDir, "summary.json")), "summary.json must exist");
    assert.ok(existsSync(join(resultsDir, "run.log")), "run.log must exist");
    assert.ok(existsSync(join(resultsDir, "results", "a.json")), "results/a.json must exist");
    assert.ok(!existsSync(join(resultsDir, "engine.lock")), "engine.lock must be released after run");

    const summary = JSON.parse(readFileSync(join(resultsDir, "summary.json"), "utf8"));
    const byId = Object.fromEntries(summary.tasks.map((t) => [t.id, t]));
    assert.equal(byId.a.state, "ok");
    assert.equal(byId.b.state, "ok");
    assert.equal(byId.c.state, "skipped");

    // Replaying the spent confirm token must refuse
    const replay = runCli(["run", manifest, "--confirm", token], { cwd: repo, state });
    assert.equal(replay.status, 1, "spent token must be refused");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
