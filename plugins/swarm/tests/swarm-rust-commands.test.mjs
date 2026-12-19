import "./helpers/isolate-home.mjs";
// Black-box CLI parity suite for Stage 4C operator commands.
// Zero imports from ../src/, ../scripts/, or ../hooks/ so the exact same tests
// run against both Rust (SWARM_CLI_BIN=auto) and Node (SWARM_CLI_BIN=node).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "swarm-4c-cmd-")));
  const repo = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(repo, { recursive: true });
  mkdirSync(state, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" }).status, 0);
  writeFileSync(
    join(state, "config.json"),
    JSON.stringify({
      allowedRoots: [repo.replace(/\\/g, "/")],
      providers: { claude: { enabled: true }, ollama: { enabled: false } },
    }),
  );
  return { root, repo, state };
}

test("4C commands suite imports no plugin internals", () => {
  const self = readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert.equal(self.match(/^\s*import\b.*["']\.\.\/(src|scripts|hooks)\//gm), null);
});

test("validate, status, wait, and report work natively", () => {
  const { root, repo, state } = makeFixture();
  try {
    const manifest = join(repo, "m.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        goal: "Check 4C",
        tasks: [{ id: "a", compute: "true" }],
      }),
    );
    const val = runCli(["validate", manifest], { cwd: repo, state });
    assert.equal(val.status, 1);
    assert.match(val.stderr, /validate is gone/);
    if (USE_RUST) assert.match(val.stderr, /swarm-impl: rust validate/);

    // Finished run fixture
    const runDir = join(state, "output", "proj", "run-ok");
    mkdirSync(join(runDir, "results"), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      join(runDir, "run.log"),
      [
        JSON.stringify({ ts: now, event: "run-start", total: 1, goal: "Check 4C" }),
        JSON.stringify({ ts: now, event: "task-start", id: "a", model: "compute" }),
        JSON.stringify({ ts: now, event: "task-end", id: "a", ok: true, durationMs: 5 }),
        JSON.stringify({ ts: now, event: "run-end", ok: true }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(runDir, "summary.json"),
      JSON.stringify({
        started: now,
        finished: now,
        tasks: [{ id: "a", model: "compute", state: "ok", ok: true, durationMs: 5 }],
      }),
    );
    writeFileSync(join(runDir, "digest.md"), "# Digest\n\nAll good.\n");

    const st = runCli(["status", runDir], { cwd: repo, state });
    assert.equal(st.status, 0, st.stderr);
    assert.equal(existsSync(join(runDir, "engine.lock")), false, "status must be read-only");
    if (USE_RUST) assert.match(st.stderr, /swarm-impl: rust status/);

    const wt = runCli(["wait", runDir, "--timeout", "5"], { cwd: repo, state });
    assert.equal(wt.status, 0, wt.stderr);
    if (USE_RUST) assert.match(wt.stderr, /swarm-impl: rust wait/);

    const rep = runCli(["report", runDir], { cwd: repo, state });
    assert.equal(rep.status, 0, rep.stderr);
    assert.equal(existsSync(join(runDir, "digest.html")), true);
    if (USE_RUST) assert.match(rep.stderr, /swarm-impl: rust report/);

    // Failed leaf -> wait exit 1
    const failDir = join(state, "output", "proj", "run-fail");
    mkdirSync(join(failDir, "results"), { recursive: true });
    writeFileSync(
      join(failDir, "run.log"),
      [
        JSON.stringify({ ts: now, event: "run-start", tasks: [{ id: "a", model: "compute" }] }),
        JSON.stringify({ ts: now, event: "start", id: "a" }),
        JSON.stringify({ ts: now, event: "done", id: "a", ok: false }),
        JSON.stringify({ ts: now, event: "run-end", ok: false }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(failDir, "summary.json"),
      JSON.stringify({ started: now, finished: now, tasks: [{ id: "a", state: "failed", ok: false }] }),
    );
    const wtFail = runCli(["wait", failDir, "--timeout", "5"], { cwd: repo, state });
    assert.equal(wtFail.status, 1, wtFail.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("models, usage/cost, grade/perf, mcp/plugins, and config init execute cleanly", () => {
  const { root, repo, state } = makeFixture();
  try {
    const models = runCli(["models"], { cwd: repo, state });
    assert.equal(models.status, 0, models.stderr);
    if (USE_RUST) assert.match(models.stderr, /swarm-impl: rust models/);

    const cost = runCli(["cost"], { cwd: repo, state });
    assert.equal(cost.status, 0, cost.stderr);
    assert.match(cost.stdout, /cost — one list per provider/);
    if (USE_RUST) assert.match(cost.stderr, /swarm-impl: rust cost/);

    const rp = runCli(["refresh-prices", "--dry-run"], { cwd: repo, state });
    assert.equal(rp.status, 0, rp.stderr);
    if (USE_RUST) assert.match(rp.stderr, /swarm-impl: rust refresh-prices/);

    const perf = runCli(["perf"], { cwd: repo, state });
    assert.equal(perf.status, 0, perf.stderr);
    if (USE_RUST) assert.match(perf.stderr, /swarm-impl: rust perf/);

    const mcp = runCli(["mcp", "list", "--json"], { cwd: repo, state });
    assert.equal(mcp.status, 0, mcp.stderr);
    JSON.parse(mcp.stdout);
    if (USE_RUST) assert.match(mcp.stderr, /swarm-impl: rust mcp/);

    const plugins = runCli(["plugins", "list", "--json"], { cwd: repo, state });
    assert.equal(plugins.status, 0, plugins.stderr);
    JSON.parse(plugins.stdout);
    if (USE_RUST) assert.match(plugins.stderr, /swarm-impl: rust plugins/);

    // grade --init and --waive on a finished run
    const runDir = join(state, "output", "proj", "run-grade");
    mkdirSync(join(runDir, "results"), { recursive: true });
    writeFileSync(
      join(runDir, "results", "a.json"),
      JSON.stringify({ id: "a", provider: "claude", model: "claude-sonnet-4-6", ok: true, output: "done" }),
    );
    writeFileSync(
      join(runDir, "summary.json"),
      JSON.stringify({
        started: new Date().toISOString(),
        finished: new Date().toISOString(),
        tasks: [{ id: "a", model: "claude-sonnet-4-6", state: "ok", ok: true }],
      }),
    );
    const gi = runCli(["grade", "--init", runDir], { cwd: repo, state });
    assert.equal(gi.status, 0, gi.stderr);
    assert.equal(existsSync(join(runDir, "grades.json")), true);

    const gw = runCli(["grade", "--waive", runDir, "--reason", "smoke test"], { cwd: repo, state });
    assert.equal(gw.status, 0, gw.stderr);
    assert.equal(existsSync(join(runDir, "grade-waiver.json")), true);

    const cfgInit = runCli(["config", "init"], { cwd: repo, state });
    assert.equal(cfgInit.status, 0, cfgInit.stderr);
    if (USE_RUST) assert.match(cfgInit.stderr, /swarm-impl: rust config/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
