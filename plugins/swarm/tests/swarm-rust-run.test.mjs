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

test("swarm run --confirm executes compute/when/deps graph, writes finished summary, invalidates edited task on resume, and validates ask", () => {
  const { root, repo, state } = makeFixture();
  try {
    const resultsDir = join(root, "run-out");
    const manifest = join(repo, "graph.json");
    const writeManifest = (seedExpr) =>
      writeFileSync(
        manifest,
        JSON.stringify({
          goal: "Stage 4B parity run",
          resultsDir,
          tasks: [
            { id: "seed", compute: seedExpr },
            { id: "derived", after: ["seed"], compute: "deps['seed'] == 1" },
            { id: "guarded", after: ["derived"], when: { from: "derived", expr: "value == true" }, compute: "2 == 2" },
            { id: "skipped", after: ["derived"], when: { from: "derived", expr: "value == false" }, compute: "1 == 1" },
          ],
        }),
      );
    writeManifest("1");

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
    assert.ok(existsSync(join(resultsDir, "results", "seed.json")), "results/seed.json must exist");
    assert.ok(!existsSync(join(resultsDir, "engine.lock")), "engine.lock must be released after run");

    const summary = JSON.parse(readFileSync(join(resultsDir, "summary.json"), "utf8"));
    assert.ok(typeof summary.finished === "string" && summary.finished.length > 0, "summary.finished must be set");
    const byId = Object.fromEntries(summary.tasks.map((t) => [t.id, t]));
    assert.equal(byId.seed.state, "ok");
    assert.equal(byId.derived.state, "ok");
    assert.equal(byId.guarded.state, "ok");
    assert.equal(byId.skipped.state, "skipped");
    const derivedRes = JSON.parse(readFileSync(join(resultsDir, "results", "derived.json"), "utf8"));
    assert.equal(derivedRes.outputJson, true);

    // Replaying the spent confirm token must refuse
    const replay = runCli(["run", manifest, "--confirm", token], { cwd: repo, state });
    assert.equal(replay.status, 1, "spent token must be refused");

    // Next preview must NOT report a live engine for a finished run
    const preview2 = runCli(["run", manifest], { cwd: repo, state });
    assert.equal(preview2.status, 0, `preview2 failed:\n${preview2.stdout}\n${preview2.stderr}`);
    assert.doesNotMatch(preview2.stdout, /live engine/i, "finished run must not appear live");

    // Editing a finished task's expression must be detected and refused without --redo
    writeManifest("2");
    const previewChanged = runCli(["run", manifest], { cwd: repo, state });
    assert.equal(previewChanged.status, 1, "editing a finished task without --redo must be refused");
    assert.match(`${previewChanged.stdout}\n${previewChanged.stderr}`, /seed.*different definition|definition changed/i);

    // Reverting to the original definition resumes cleanly with a fresh token and reuses cached results
    writeManifest("1");
    const stampMarker = (id, marker) => {
      const p = join(resultsDir, "results", `${id}.json`);
      const obj = JSON.parse(readFileSync(p, "utf8"));
      obj._parityMarker = marker;
      writeFileSync(p, JSON.stringify(obj, null, 2));
    };
    stampMarker("seed", "cached");
    stampMarker("derived", "cached");
    const preview3 = runCli(["run", manifest], { cwd: repo, state });
    assert.equal(preview3.status, 0, `preview3 resume failed:\n${preview3.stdout}\n${preview3.stderr}`);
    const m3 = preview3.stdout.match(/--confirm ([0-9a-f]{12,})/);
    assert.ok(m3, `missing fresh confirm token:\n${preview3.stdout}`);
    const resumed = runCli(["run", manifest, "--confirm", m3[1]], { cwd: repo, state });
    assert.equal(resumed.status, 0, `resume failed:\n${resumed.stdout}\n${resumed.stderr}`);
    const seedAfter = JSON.parse(readFileSync(join(resultsDir, "results", "seed.json"), "utf8"));
    assert.equal(seedAfter.outputJson, 1);
    assert.equal(seedAfter._parityMarker, "cached", "plain resume must reuse cached seed.json");
    const derivedAfter = JSON.parse(readFileSync(join(resultsDir, "results", "derived.json"), "utf8"));
    assert.equal(derivedAfter._parityMarker, "cached", "plain resume must reuse cached derived.json");

    // --redo seed must freshly re-execute seed and its dependents (overwriting cached rows)
    const previewRedo = runCli(["run", manifest, "--redo", "seed"], { cwd: repo, state });
    assert.equal(previewRedo.status, 0, `preview --redo failed:\n${previewRedo.stdout}\n${previewRedo.stderr}`);
    const mRedo = previewRedo.stdout.match(/--confirm ([0-9a-f]{12,})/);
    assert.ok(mRedo, `missing redo confirm token:\n${previewRedo.stdout}`);
    const redone = runCli(["run", manifest, "--redo", "seed", "--confirm", mRedo[1]], { cwd: repo, state });
    assert.equal(redone.status, 0, `run --redo failed:\n${redone.stdout}\n${redone.stderr}`);
    const seedRedone = JSON.parse(readFileSync(join(resultsDir, "results", "seed.json"), "utf8"));
    assert.equal(seedRedone.outputJson, 1);
    assert.equal(seedRedone._parityMarker, undefined, "--redo seed must rewrite seed.json");
    const derivedRedone = JSON.parse(readFileSync(join(resultsDir, "results", "derived.json"), "utf8"));
    assert.equal(derivedRedone.outputJson, true);
    assert.equal(derivedRedone._parityMarker, undefined, "--redo seed must also re-execute and rewrite derived.json");

    // --redo with an unknown ID must fail cleanly on dispatch
    const unknownRedo = runCli(["run", manifest, "--redo", "nonexistent", "--confirm", "test"], {
      cwd: repo,
      state,
      extraEnv: { SWARM_CONFIRMED: "1" },
    });
    assert.notEqual(unknownRedo.status, 0, "--redo with unknown task id must fail");
    assert.match(`${unknownRedo.stdout}\n${unknownRedo.stderr}`, /unknown|nonexistent/i);

    // --redo combined with --force must be refused on dispatch
    const redoForce = runCli(["run", manifest, "--redo", "seed", "--force", "--confirm", "test"], {
      cwd: repo,
      state,
      extraEnv: { SWARM_CONFIRMED: "1" },
    });
    assert.notEqual(redoForce.status, 0, "--redo combined with --force must be refused");

    // swarm ask on a compute task with no sessionId must fail cleanly on both engines
    const askRes = runCli(["ask", resultsDir, "seed", "why?"], { cwd: repo, state });
    assert.notEqual(askRes.status, 0, "ask without recorded sessionId must fail");
    if (USE_RUST) {
      assert.match(askRes.stderr, /swarm-impl: rust ask/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
