import "./helpers/isolate-home.mjs";
// Black-box CLI parity suite for operator commands.
// Zero imports from ../src/, ../scripts/, or ../hooks/ so the exact same tests
// run against both Rust (SWARM_CLI_BIN=auto) and Node (SWARM_CLI_BIN=node).
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { USE_RUST, makeParityFixture, runCli } from "./helpers/rust-parity.mjs";

const makeFixture = () => makeParityFixture({ prefix: "swarm-4c-cmd-" });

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

    const stWatch = runCli(["status", runDir, "--watch", "--interval", "1"], {
      cwd: repo,
      state,
      extraEnv: { SWARM_WATCH_TICKS: "1" },
    });
    assert.equal(stWatch.status, 0, stWatch.stderr);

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

    // Provide a portable fake claude CLI so mcp/plugins list works in CI without claude installed
    const fakeBinDir = join(root, "fake-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeJs = join(fakeBinDir, "fake-claude.mjs");
    writeFileSync(
      fakeJs,
      `const args = process.argv.slice(2);\n` +
        `if (args[0] === "mcp") console.log("demo: http://localhost:1 - connected");\n` +
        `else console.log("[]");\n`,
    );
    const fakeClaude = join(fakeBinDir, process.platform === "win32" ? "claude.cmd" : "claude");
    if (process.platform === "win32") {
      writeFileSync(fakeClaude, `@ECHO off\r\nnode "%~dp0\\fake-claude.mjs" %*\r\n`);
    } else {
      writeFileSync(fakeClaude, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`);
      chmodSync(fakeClaude, 0o755);
    }
    const cfgPath = join(state, "config.json");
    const cfgObj = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfgObj.claudePath = fakeClaude;
    writeFileSync(cfgPath, JSON.stringify(cfgObj));

    const mcp = runCli(["mcp", "list", "--json"], { cwd: repo, state });
    assert.equal(mcp.status, 0, mcp.stderr);
    JSON.parse(mcp.stdout);
    if (USE_RUST) assert.match(mcp.stderr, /swarm-impl: rust mcp/);

    const plugins = runCli(["plugins", "list", "--json"], { cwd: repo, state });
    assert.equal(plugins.status, 0, plugins.stderr);
    JSON.parse(plugins.stdout);
    if (USE_RUST) assert.match(plugins.stderr, /swarm-impl: rust plugins/);

    // grade --init, --file validation & persistence, perf populated scores, and --waive
    const runDir = join(state, "output", "proj", "run-grade");
    mkdirSync(join(runDir, "results"), { recursive: true });
    writeFileSync(
      join(runDir, "manifest.json"),
      JSON.stringify({ tasks: [{ id: "a", model: "claude-sonnet-4-6", effort: "high" }] }),
    );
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
    const gradesPath = join(runDir, "grades.json");
    assert.equal(existsSync(gradesPath), true);

    // Reject completed row with missing grades
    const badGrades = JSON.parse(readFileSync(gradesPath, "utf8"));
    badGrades.session = "test-session";
    badGrades.rows[0].domain = "rust";
    badGrades.rows[0].task = "review";
    badGrades.rows[0].outcome = "completed";
    delete badGrades.rows[0].grades;
    writeFileSync(gradesPath, JSON.stringify(badGrades, null, 2));
    const gfBad = runCli(["grade", "--file", gradesPath], { cwd: repo, state });
    assert.equal(gfBad.status, 1, "completed row without grades must be refused");

    // Reject completed row with non-integer float grade
    badGrades.rows[0].grades = { adherence: 8.5, handoff: 8, truthfulness: 9, depth: 8 };
    writeFileSync(gradesPath, JSON.stringify(badGrades, null, 2));
    const gfFloat = runCli(["grade", "--file", gradesPath], { cwd: repo, state });
    assert.equal(gfFloat.status, 1, "float grades must be refused");

    // Accept valid grades, persist assessedBy + effort, and render populated perf values
    badGrades.rows[0].grades = { adherence: 9, handoff: 8, truthfulness: 9, depth: 8 };
    badGrades.rows[0].note = "clean run";
    writeFileSync(gradesPath, JSON.stringify(badGrades, null, 2));
    const gfOk = runCli(["grade", "--file", gradesPath], { cwd: repo, state });
    assert.equal(gfOk.status, 0, gfOk.stderr);
    const stored = JSON.parse(readFileSync(join(state, "model-scores.jsonl"), "utf8").trim().split("\n").pop());
    assert.equal(stored.assessedBy?.session, "test-session");
    assert.equal(stored.outcome, "completed");

    const perf = runCli(["perf"], { cwd: repo, state });
    assert.equal(perf.status, 0, perf.stderr);
    assert.match(perf.stdout, /claude-sonnet-4-6/);
    assert.match(perf.stdout, /\b[789]\.\d\d\b/, `expected numeric aspect scores in perf output:\n${perf.stdout}`);
    if (USE_RUST) assert.match(perf.stderr, /swarm-impl: rust perf/);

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
